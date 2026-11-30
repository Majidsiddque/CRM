-- Migration 008: Final database-level security hardening for login challenges.
--
-- Fixes both findings from the read-only security audit of migration 007:
--   1. Finding 1 (Medium): PostgreSQL now independently enforces the maximum
--      5-minute challenge lifetime via both a validated table CHECK constraint
--      (`revoked_at IS NOT NULL OR (expires_at > created_at AND expires_at <= created_at + INTERVAL '5 minutes')`)
--      and explicit database-time validation in `auth_create_login_challenge()`,
--      while preserving historical `created_at` and `expires_at` audit values.
--   2. Finding 2 (Low): `auth_consume_login_challenge()` now revokes the
--      challenge (`revoked_at = COALESCE(revoked_at, now())`) when a valid
--      challenge is presented with a foreign or inactive institute, preventing
--      any further reuse or probing while creating no session or refresh token.
--
-- Security invariants preserved:
--   - All functions remain owned by `auth_executor`, `SECURITY DEFINER`,
--     pinned to `SET search_path = pg_catalog, pg_temp`.
--   - EXECUTE remains denied to PUBLIC and `app_user`, granted only to `auth_app_user`.
--   - No new direct table privileges are granted to `app_user` or `auth_app_user`.
--   - Idempotent and Amazon RDS PostgreSQL compatible.

-- ---------------------------------------------------------------------------
-- 1. Ensure migration principal can transfer ownership to auth_executor on RDS
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    EXECUTE format('GRANT auth_executor TO %I', current_user);
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Revoke any pre-existing anomalous rows WITHOUT rewriting historical
--    created_at or expires_at timestamps, then add a validated CHECK constraint
--    enforcing the 5-minute maximum lifetime on all active (unrevoked) rows.
-- ---------------------------------------------------------------------------
UPDATE public.auth_login_challenges
   SET revoked_at = COALESCE(revoked_at, now())
 WHERE expires_at <= created_at
    OR expires_at > created_at + INTERVAL '5 minutes';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_constraint con
          JOIN pg_catalog.pg_class tbl ON tbl.oid = con.conrelid
          JOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace
         WHERE ns.nspname = 'public'
           AND tbl.relname = 'auth_login_challenges'
           AND con.conname = 'chk_auth_login_challenges_max_lifetime'
    ) THEN
        ALTER TABLE public.auth_login_challenges
            ADD CONSTRAINT chk_auth_login_challenges_max_lifetime
            CHECK (
                revoked_at IS NOT NULL
                OR (
                    expires_at > created_at
                    AND expires_at <= created_at + INTERVAL '5 minutes'
                )
            );
    END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 3. Harden auth_create_login_challenge() to enforce database-time 5-minute max
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_create_login_challenge(
    p_user_id UUID,
    p_challenge_hash CHAR(64),
    p_allowed_institute_ids UUID[],
    p_expires_at TIMESTAMPTZ
)
RETURNS UUID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_now TIMESTAMPTZ := now();
    v_challenge_id UUID;
    v_distinct_count INT;
    v_verified_count INT;
BEGIN
    IF p_challenge_hash IS NULL OR p_challenge_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Invalid login challenge hash format';
    END IF;

    IF p_expires_at IS NULL OR p_expires_at <= v_now THEN
        RAISE EXCEPTION 'Login challenge expiration must be in the future';
    END IF;

    IF p_expires_at > v_now + INTERVAL '5 minutes' THEN
        RAISE EXCEPTION 'Login challenge expiration cannot exceed 5 minutes';
    END IF;

    SELECT count(DISTINCT inst_id)
      INTO v_distinct_count
      FROM unnest(COALESCE(p_allowed_institute_ids, ARRAY[]::UUID[])) AS inst_id;

    IF v_distinct_count < 2 THEN
        RAISE EXCEPTION 'Login challenge requires at least two distinct institutes';
    END IF;

    -- Verify user is active and owns an active membership in every listed institute.
    SELECT count(DISTINCT m.institute_id)
      INTO v_verified_count
      FROM public.users u
      JOIN public.institute_memberships m
        ON m.user_id = u.id
     WHERE u.id = p_user_id
       AND u.is_active = true
       AND m.is_active = true
       AND m.institute_id = ANY(p_allowed_institute_ids);

    IF v_verified_count <> v_distinct_count THEN
        RAISE EXCEPTION 'Invalid user or unverified institute memberships for login challenge';
    END IF;

    INSERT INTO public.auth_login_challenges
        (user_id, challenge_hash, allowed_institute_ids, created_at, expires_at)
    VALUES (
        p_user_id,
        p_challenge_hash,
        p_allowed_institute_ids,
        v_now,
        p_expires_at
    )
    RETURNING id INTO v_challenge_id;

    RETURN v_challenge_id;
END;
$$;

ALTER FUNCTION public.auth_create_login_challenge(UUID, CHAR(64), UUID[], TIMESTAMPTZ)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_create_login_challenge(UUID, CHAR(64), UUID[], TIMESTAMPTZ) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_create_login_challenge(UUID, CHAR(64), UUID[], TIMESTAMPTZ) TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 4. Harden auth_consume_login_challenge() to revoke the challenge on any
--    foreign or inactive institute selection attempt (without creating a session)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_consume_login_challenge(
    p_challenge_hash CHAR(64),
    p_institute_id UUID,
    p_refresh_token_hash CHAR(64),
    p_session_expires_at TIMESTAMPTZ,
    p_user_agent TEXT,
    p_ip_address TEXT
)
RETURNS TABLE (
    status TEXT,
    session_id UUID,
    family_id UUID,
    user_id UUID,
    email VARCHAR(255),
    full_name VARCHAR(150),
    institute_id UUID,
    membership_id UUID,
    role VARCHAR(20)
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_now TIMESTAMPTZ := now();
    v_ch RECORD;
    v_mem RECORD;
    v_session_id UUID;
    v_family_id UUID;
BEGIN
    IF p_challenge_hash IS NULL OR p_challenge_hash !~ '^[0-9a-f]{64}$' THEN
        RETURN QUERY SELECT 'invalid'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
        RETURN;
    END IF;

    -- Lock the challenge row so concurrent consumption attempts serialize strictly.
    SELECT
        c.id,
        c.user_id,
        c.allowed_institute_ids,
        c.expires_at,
        c.consumed_at,
        c.revoked_at
      INTO v_ch
      FROM public.auth_login_challenges c
     WHERE c.challenge_hash = p_challenge_hash
     FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'invalid'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
        RETURN;
    END IF;

    IF v_ch.consumed_at IS NOT NULL THEN
        -- Replay detected: invalidate any remaining unused challenges for this user.
        UPDATE public.auth_login_challenges
           SET revoked_at = COALESCE(revoked_at, v_now)
         WHERE auth_login_challenges.user_id = v_ch.user_id
           AND consumed_at IS NULL
           AND revoked_at IS NULL;

        RETURN QUERY SELECT 'replayed'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
        RETURN;
    END IF;

    IF v_ch.revoked_at IS NOT NULL THEN
        RETURN QUERY SELECT 'revoked'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
        RETURN;
    END IF;

    IF v_ch.expires_at <= v_now THEN
        UPDATE public.auth_login_challenges
           SET revoked_at = COALESCE(revoked_at, v_now)
         WHERE id = v_ch.id;

        RETURN QUERY SELECT 'expired'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
        RETURN;
    END IF;

    -- Foreign institute attempt: revoke this challenge immediately and create no session.
    IF p_institute_id IS NULL OR NOT (p_institute_id = ANY(v_ch.allowed_institute_ids)) THEN
        UPDATE public.auth_login_challenges
           SET revoked_at = COALESCE(revoked_at, v_now)
         WHERE id = v_ch.id;

        RETURN QUERY SELECT 'forbidden'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
        RETURN;
    END IF;

    SELECT
        u.id AS user_id,
        u.email,
        u.full_name,
        m.id AS membership_id,
        m.institute_id,
        m.role
      INTO v_mem
      FROM public.users u
      JOIN public.institute_memberships m
        ON m.user_id = u.id
     WHERE u.id = v_ch.user_id
       AND u.is_active = true
       AND m.institute_id = p_institute_id
       AND m.is_active = true
     LIMIT 1;

    -- Inactive user or inactive membership: revoke this challenge and create no session.
    IF NOT FOUND THEN
        UPDATE public.auth_login_challenges
           SET revoked_at = COALESCE(revoked_at, v_now)
         WHERE id = v_ch.id;

        RETURN QUERY SELECT 'forbidden'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
        RETURN;
    END IF;

    IF p_refresh_token_hash IS NULL OR p_refresh_token_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Invalid refresh token hash format';
    END IF;

    IF p_session_expires_at IS NULL OR p_session_expires_at <= v_now THEN
        RAISE EXCEPTION 'Session expiration must be in the future';
    END IF;

    -- Atomically consume this challenge and revoke any other unused challenges for the user.
    UPDATE public.auth_login_challenges
       SET consumed_at = v_now
     WHERE id = v_ch.id;

    UPDATE public.auth_login_challenges
       SET revoked_at = COALESCE(revoked_at, v_now)
     WHERE auth_login_challenges.user_id = v_ch.user_id
       AND id <> v_ch.id
       AND consumed_at IS NULL
       AND revoked_at IS NULL;

    -- Create the actual authenticated session + initial hashed refresh token.
    INSERT INTO public.auth_sessions
        (user_id, institute_id, membership_id, user_agent, ip_address, expires_at)
    VALUES (
        v_mem.user_id,
        v_mem.institute_id,
        v_mem.membership_id,
        CASE WHEN p_user_agent IS NULL THEN NULL ELSE left(p_user_agent, 300) END,
        CASE WHEN p_ip_address IS NULL THEN NULL ELSE left(p_ip_address, 64) END,
        p_session_expires_at
    )
    RETURNING id, auth_sessions.family_id
      INTO v_session_id, v_family_id;

    INSERT INTO public.auth_refresh_tokens
        (session_id, family_id, token_hash, expires_at)
    VALUES (v_session_id, v_family_id, p_refresh_token_hash, p_session_expires_at);

    UPDATE public.users
       SET last_login_at = v_now,
           updated_at = v_now
     WHERE id = v_mem.user_id;

    RETURN QUERY SELECT
        'ok'::TEXT,
        v_session_id,
        v_family_id,
        v_mem.user_id,
        v_mem.email,
        v_mem.full_name,
        v_mem.institute_id,
        v_mem.membership_id,
        v_mem.role;
END;
$$;

ALTER FUNCTION public.auth_consume_login_challenge(CHAR(64), UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_consume_login_challenge(CHAR(64), UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_consume_login_challenge(CHAR(64), UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT) TO auth_app_user;

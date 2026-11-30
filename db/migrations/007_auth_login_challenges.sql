-- Migration 007: Single-use, short-lived multi-institute login challenges
-- and narrowly scoped read-only institute display name lookup.
--
-- Security architecture:
--   - `public.auth_login_challenges` stores ONLY 64-hex SHA-256 hashes of
--     cryptographically random login challenges (never raw challenge tokens or
--     passwords).
--   - Direct access to `public.auth_login_challenges` is revoked from PUBLIC,
--     `app_user`, and `auth_app_user`. Only `auth_executor` receives
--     SELECT, INSERT, UPDATE (no DELETE / TRUNCATE).
--   - `auth_executor` receives column-level `SELECT (id, name)` ONLY on
--     `public.institutes` so `auth_find_user_for_login` can return display names
--     without broad table access.
--   - `auth_consume_login_challenge` locks the challenge row with `FOR UPDATE`,
--     enforcing single-use atomic consumption, concurrent double-consumption
--     prevention, expiry checks, membership binding, and invalidation of any
--     other unused challenges for that user upon completion.
--   - All business tables retain `FORCE ROW LEVEL SECURITY` unchanged.

-- ---------------------------------------------------------------------------
-- 1. Ensure migration principal can transfer ownership to auth_executor on RDS
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    EXECUTE format('GRANT auth_executor TO %I', current_user);
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Narrowly scoped column-level read-only institute name grant
-- ---------------------------------------------------------------------------
GRANT SELECT (id, name) ON TABLE public.institutes TO auth_executor;

-- ---------------------------------------------------------------------------
-- 3. auth_login_challenges table (SHA-256 hashes only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_login_challenges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id),
    challenge_hash CHAR(64) NOT NULL,
    allowed_institute_ids UUID[] NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    CONSTRAINT uq_auth_login_challenges_hash UNIQUE (challenge_hash),
    CONSTRAINT chk_auth_login_challenges_hash_hex CHECK (challenge_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT chk_auth_login_challenges_institutes_nonempty CHECK (array_length(allowed_institute_ids, 1) >= 2)
);

CREATE INDEX IF NOT EXISTS idx_auth_login_challenges_user_active
    ON public.auth_login_challenges (user_id)
    WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_auth_login_challenges_expires_at
    ON public.auth_login_challenges (expires_at);

REVOKE ALL ON TABLE public.auth_login_challenges FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_login_challenges FROM app_user;
REVOKE ALL ON TABLE public.auth_login_challenges FROM auth_app_user;
GRANT SELECT, INSERT, UPDATE ON TABLE public.auth_login_challenges TO auth_executor;

-- ---------------------------------------------------------------------------
-- 4. Update auth_find_user_for_login to include institute_name
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.auth_find_user_for_login(TEXT);

CREATE FUNCTION public.auth_find_user_for_login(p_email TEXT)
RETURNS TABLE (
    user_id UUID,
    email VARCHAR(255),
    full_name VARCHAR(150),
    password_hash TEXT,
    user_active BOOLEAN,
    membership_id UUID,
    institute_id UUID,
    institute_name TEXT,
    role VARCHAR(20),
    membership_active BOOLEAN
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT
        u.id AS user_id,
        u.email,
        u.full_name,
        u.password_hash,
        u.is_active AS user_active,
        m.id AS membership_id,
        m.institute_id,
        i.name AS institute_name,
        m.role,
        m.is_active AS membership_active
    FROM public.users u
    LEFT JOIN public.institute_memberships m
      ON m.user_id = u.id
     AND m.is_active = true
    LEFT JOIN public.institutes i
      ON i.id = m.institute_id
    WHERE u.email = lower(btrim(p_email))
    ORDER BY m.created_at ASC;
$$;

ALTER FUNCTION public.auth_find_user_for_login(TEXT)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_find_user_for_login(TEXT) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_find_user_for_login(TEXT) TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 5. Create single-use login challenge bound to user + verified memberships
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
    v_challenge_id UUID;
    v_distinct_count INT;
    v_verified_count INT;
BEGIN
    IF p_challenge_hash IS NULL OR p_challenge_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Invalid login challenge hash format';
    END IF;

    IF p_expires_at IS NULL OR p_expires_at <= now() THEN
        RAISE EXCEPTION 'Login challenge expiration must be in the future';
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
        (user_id, challenge_hash, allowed_institute_ids, expires_at)
    VALUES (
        p_user_id,
        p_challenge_hash,
        p_allowed_institute_ids,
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
-- 6. Atomically consume login challenge, verify membership, invalidate other
--    unused challenges, and create the authenticated session + refresh token.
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
           SET revoked_at = COALESCE(revoked_at, now())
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

    IF v_ch.expires_at <= now() THEN
        UPDATE public.auth_login_challenges
           SET revoked_at = COALESCE(revoked_at, now())
         WHERE id = v_ch.id;

        RETURN QUERY SELECT 'expired'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
        RETURN;
    END IF;

    -- Verify selected institute is both bound to this challenge AND currently active for this user.
    IF p_institute_id IS NULL OR NOT (p_institute_id = ANY(v_ch.allowed_institute_ids)) THEN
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

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'forbidden'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
        RETURN;
    END IF;

    IF p_refresh_token_hash IS NULL OR p_refresh_token_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Invalid refresh token hash format';
    END IF;

    IF p_session_expires_at IS NULL OR p_session_expires_at <= now() THEN
        RAISE EXCEPTION 'Session expiration must be in the future';
    END IF;

    -- Atomically consume this challenge and revoke any other unused challenges for the user.
    UPDATE public.auth_login_challenges
       SET consumed_at = now()
     WHERE id = v_ch.id;

    UPDATE public.auth_login_challenges
       SET revoked_at = COALESCE(revoked_at, now())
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
       SET last_login_at = now(),
           updated_at = now()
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

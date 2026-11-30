-- Migration 005: Hardening global authentication tables with a dedicated
-- restricted `auth_executor` role and narrowly scoped SECURITY DEFINER functions.
--
-- Security architecture:
--   - `auth_executor` is NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE,
--     NOINHERIT, NOBYPASSRLS and is NEVER granted to `app_user`.
--   - `app_user` loses ALL direct SELECT/INSERT/UPDATE/DELETE/TRUNCATE
--     privileges on `public.users`, `public.institute_memberships`,
--     `public.auth_sessions`, and `public.auth_refresh_tokens`.
--   - `app_user` may ONLY invoke the six narrowly scoped SECURITY DEFINER
--     functions defined below (each pinned to `SET search_path = pg_catalog, pg_temp`).
--   - All business tables retain `FORCE ROW LEVEL SECURITY` unchanged.
--   - Idempotent and Amazon RDS PostgreSQL compatible: grants `auth_executor`
--     membership to `current_user` (the migration principal, never `app_user`)
--     so `ALTER FUNCTION ... OWNER TO auth_executor` succeeds under `rds_superuser`.

-- ---------------------------------------------------------------------------
-- 1. Restricted auth_executor role (idempotent, RDS-compatible)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'auth_executor'
    ) THEN
        CREATE ROLE auth_executor
            NOLOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOBYPASSRLS;
    END IF;
    EXECUTE format('GRANT auth_executor TO %I', current_user);
END
$$;

-- Least-privilege grants to auth_executor (no DELETE / TRUNCATE)
GRANT USAGE ON SCHEMA public TO auth_executor;

REVOKE ALL ON TABLE public.users FROM PUBLIC;
REVOKE ALL ON TABLE public.institute_memberships FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_sessions FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_refresh_tokens FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON TABLE public.users TO auth_executor;
GRANT SELECT, INSERT, UPDATE ON TABLE public.institute_memberships TO auth_executor;
GRANT SELECT, INSERT, UPDATE ON TABLE public.auth_sessions TO auth_executor;
GRANT SELECT, INSERT, UPDATE ON TABLE public.auth_refresh_tokens TO auth_executor;

-- ---------------------------------------------------------------------------
-- 2. Narrowly scoped SECURITY DEFINER functions owned by auth_executor
-- ---------------------------------------------------------------------------

-- 2a. Login lookup by normalized email (returns at most 1 row)
CREATE OR REPLACE FUNCTION public.auth_find_user_for_login(p_email TEXT)
RETURNS TABLE (
    user_id UUID,
    email VARCHAR(255),
    full_name VARCHAR(150),
    password_hash TEXT,
    user_active BOOLEAN,
    membership_id UUID,
    institute_id UUID,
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
        m.role,
        m.is_active AS membership_active
    FROM public.users u
    LEFT JOIN public.institute_memberships m
      ON m.user_id = u.id
     AND m.is_active = true
    WHERE u.email = lower(btrim(p_email))
    ORDER BY m.created_at ASC
    LIMIT 1;
$$;

ALTER FUNCTION public.auth_find_user_for_login(TEXT)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_find_user_for_login(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_find_user_for_login(TEXT) TO app_user;

-- 2b. Create auth session + initial hashed refresh token + update last_login_at
--     Verifies that (p_membership_id, p_user_id, p_institute_id) is an active
--     membership for an active user to prevent cross-institute session forgery.
CREATE OR REPLACE FUNCTION public.auth_create_session(
    p_user_id UUID,
    p_institute_id UUID,
    p_membership_id UUID,
    p_token_hash CHAR(64),
    p_expires_at TIMESTAMPTZ,
    p_user_agent TEXT,
    p_ip_address TEXT
)
RETURNS TABLE (
    session_id UUID,
    family_id UUID
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_session_id UUID;
    v_family_id UUID;
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM public.users u
          JOIN public.institute_memberships m
            ON m.user_id = u.id
         WHERE u.id = p_user_id
           AND u.is_active = true
           AND m.id = p_membership_id
           AND m.institute_id = p_institute_id
           AND m.is_active = true
    ) THEN
        RAISE EXCEPTION 'Invalid or inactive user membership for session creation';
    END IF;

    INSERT INTO public.auth_sessions
        (user_id, institute_id, membership_id, user_agent, ip_address, expires_at)
    VALUES (
        p_user_id,
        p_institute_id,
        p_membership_id,
        CASE WHEN p_user_agent IS NULL THEN NULL ELSE left(p_user_agent, 300) END,
        CASE WHEN p_ip_address IS NULL THEN NULL ELSE left(p_ip_address, 64) END,
        p_expires_at
    )
    RETURNING id, auth_sessions.family_id
      INTO v_session_id, v_family_id;

    INSERT INTO public.auth_refresh_tokens
        (session_id, family_id, token_hash, expires_at)
    VALUES (v_session_id, v_family_id, p_token_hash, p_expires_at);

    UPDATE public.users
       SET last_login_at = now(),
           updated_at = now()
     WHERE id = p_user_id;

    RETURN QUERY SELECT v_session_id, v_family_id;
END;
$$;

ALTER FUNCTION public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT) TO app_user;

-- 2c. Validate active session + active user + active membership on every request
CREATE OR REPLACE FUNCTION public.auth_validate_active_session(
    p_session_id UUID,
    p_user_id UUID
)
RETURNS TABLE (
    user_id UUID,
    email VARCHAR(255),
    full_name VARCHAR(150),
    institute_id UUID,
    membership_id UUID,
    role VARCHAR(20),
    session_id UUID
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
        m.institute_id,
        m.id AS membership_id,
        m.role,
        s.id AS session_id
    FROM public.auth_sessions s
    JOIN public.users u
      ON u.id = s.user_id
    JOIN public.institute_memberships m
      ON m.id = s.membership_id
     AND m.user_id = u.id
     AND m.institute_id = s.institute_id
    WHERE s.id = p_session_id
      AND s.user_id = p_user_id
      AND s.revoked_at IS NULL
      AND s.expires_at > now()
      AND u.is_active = true
      AND m.is_active = true
    LIMIT 1;
$$;

ALTER FUNCTION public.auth_validate_active_session(UUID, UUID)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_validate_active_session(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_validate_active_session(UUID, UUID) TO app_user;

-- 2d. Atomic refresh-token rotation with FOR UPDATE serialization & replay family revocation
CREATE OR REPLACE FUNCTION public.auth_rotate_refresh_token(
    p_token_hash CHAR(64),
    p_new_token_hash CHAR(64),
    p_new_expires_at TIMESTAMPTZ
)
RETURNS TABLE (
    status TEXT,
    user_id UUID,
    email VARCHAR(255),
    full_name VARCHAR(150),
    institute_id UUID,
    membership_id UUID,
    role VARCHAR(20),
    session_id UUID
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_rec RECORD;
    v_new_token_id UUID;
BEGIN
    SELECT
        t.id,
        t.session_id,
        t.family_id,
        t.expires_at,
        t.consumed_at,
        t.revoked_at,
        s.revoked_at AS session_revoked_at,
        s.expires_at AS session_expires_at,
        u.id AS user_id,
        u.email,
        u.full_name,
        u.is_active AS user_active,
        m.id AS membership_id,
        m.institute_id,
        m.role,
        m.is_active AS membership_active
      INTO v_rec
      FROM public.auth_refresh_tokens t
      JOIN public.auth_sessions s
        ON s.id = t.session_id
      JOIN public.users u
        ON u.id = s.user_id
      JOIN public.institute_memberships m
        ON m.id = s.membership_id
       AND m.user_id = u.id
       AND m.institute_id = s.institute_id
     WHERE t.token_hash = p_token_hash
     FOR UPDATE OF t, s;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'invalid'::TEXT, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20), NULL::UUID;
        RETURN;
    END IF;

    -- Replay detection: presenting an already-consumed token revokes the entire family.
    IF v_rec.consumed_at IS NOT NULL THEN
        UPDATE public.auth_refresh_tokens
           SET revoked_at = COALESCE(revoked_at, now())
         WHERE family_id = v_rec.family_id;

        UPDATE public.auth_sessions
           SET revoked_at = COALESCE(revoked_at, now()),
               revoked_reason = COALESCE(revoked_reason, 'refresh_token_reuse')
         WHERE family_id = v_rec.family_id;

        RETURN QUERY SELECT 'reuse_detected'::TEXT, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20), NULL::UUID;
        RETURN;
    END IF;

    IF v_rec.revoked_at IS NOT NULL OR v_rec.session_revoked_at IS NOT NULL THEN
        RETURN QUERY SELECT 'revoked'::TEXT, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20), NULL::UUID;
        RETURN;
    END IF;

    IF v_rec.expires_at <= now() OR v_rec.session_expires_at <= now() THEN
        RETURN QUERY SELECT 'expired'::TEXT, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20), NULL::UUID;
        RETURN;
    END IF;

    IF NOT v_rec.user_active OR NOT v_rec.membership_active THEN
        RETURN QUERY SELECT 'inactive_account'::TEXT, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20), NULL::UUID;
        RETURN;
    END IF;

    INSERT INTO public.auth_refresh_tokens
        (session_id, family_id, token_hash, expires_at)
    VALUES (v_rec.session_id, v_rec.family_id, p_new_token_hash, p_new_expires_at)
    RETURNING id INTO v_new_token_id;

    UPDATE public.auth_refresh_tokens
       SET consumed_at = now(),
           replaced_by_token_id = v_new_token_id
     WHERE id = v_rec.id;

    UPDATE public.auth_sessions
       SET last_seen_at = now(),
           expires_at = GREATEST(expires_at, p_new_expires_at)
     WHERE id = v_rec.session_id;

    RETURN QUERY SELECT
        'ok'::TEXT,
        v_rec.user_id,
        v_rec.email,
        v_rec.full_name,
        v_rec.institute_id,
        v_rec.membership_id,
        v_rec.role,
        v_rec.session_id;
END;
$$;

ALTER FUNCTION public.auth_rotate_refresh_token(CHAR(64), CHAR(64), TIMESTAMPTZ)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_rotate_refresh_token(CHAR(64), CHAR(64), TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_rotate_refresh_token(CHAR(64), CHAR(64), TIMESTAMPTZ) TO app_user;

-- 2e. Atomic session + token-family revocation by session_id or refresh token hash
CREATE OR REPLACE FUNCTION public.auth_revoke_session(
    p_session_id UUID,
    p_token_hash CHAR(64),
    p_reason TEXT DEFAULT 'logout'
)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_session_id UUID := p_session_id;
    v_family_id UUID;
BEGIN
    IF v_session_id IS NULL AND p_token_hash IS NOT NULL THEN
        SELECT session_id
          INTO v_session_id
          FROM public.auth_refresh_tokens
         WHERE token_hash = p_token_hash
         LIMIT 1;
    END IF;

    IF v_session_id IS NULL THEN
        RETURN;
    END IF;

    UPDATE public.auth_sessions
       SET revoked_at = COALESCE(revoked_at, now()),
           revoked_reason = COALESCE(revoked_reason, left(COALESCE(p_reason, 'logout'), 100))
     WHERE id = v_session_id
    RETURNING family_id INTO v_family_id;

    IF v_family_id IS NOT NULL THEN
        UPDATE public.auth_refresh_tokens
           SET revoked_at = COALESCE(revoked_at, now())
         WHERE family_id = v_family_id;
    END IF;
END;
$$;

ALTER FUNCTION public.auth_revoke_session(UUID, CHAR(64), TEXT)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_revoke_session(UUID, CHAR(64), TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_revoke_session(UUID, CHAR(64), TEXT) TO app_user;

-- 2f. Atomic institute user + membership provisioning (role validated, email normalized)
CREATE OR REPLACE FUNCTION public.auth_create_institute_user(
    p_institute_id UUID,
    p_email TEXT,
    p_full_name TEXT,
    p_password_hash TEXT,
    p_role TEXT
)
RETURNS TABLE (
    id UUID,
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
    v_user_id UUID;
    v_email VARCHAR(255);
    v_full_name VARCHAR(150);
    v_membership_id UUID;
    v_inst_id UUID;
    v_role VARCHAR(20);
BEGIN
    IF p_role NOT IN ('ADMIN', 'STAFF', 'VIEWER') THEN
        RAISE EXCEPTION 'Invalid role: %', p_role;
    END IF;

    INSERT INTO public.users (email, full_name, password_hash)
    VALUES (lower(btrim(p_email)), left(btrim(p_full_name), 150), p_password_hash)
    RETURNING users.id, users.email, users.full_name
      INTO v_user_id, v_email, v_full_name;

    INSERT INTO public.institute_memberships (user_id, institute_id, role)
    VALUES (v_user_id, p_institute_id, p_role)
    RETURNING institute_memberships.id, institute_memberships.institute_id, institute_memberships.role
      INTO v_membership_id, v_inst_id, v_role;

    RETURN QUERY SELECT v_user_id, v_email, v_full_name, v_inst_id, v_membership_id, v_role;
END;
$$;

ALTER FUNCTION public.auth_create_institute_user(UUID, TEXT, TEXT, TEXT, TEXT)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_create_institute_user(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_create_institute_user(UUID, TEXT, TEXT, TEXT, TEXT) TO app_user;

-- ---------------------------------------------------------------------------
-- 3. Revoke ALL direct app_user privileges on authentication tables
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE public.users FROM app_user;
REVOKE ALL ON TABLE public.institute_memberships FROM app_user;
REVOKE ALL ON TABLE public.auth_sessions FROM app_user;
REVOKE ALL ON TABLE public.auth_refresh_tokens FROM app_user;

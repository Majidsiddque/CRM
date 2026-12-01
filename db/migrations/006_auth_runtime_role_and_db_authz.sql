-- Migration 006: Dedicated authentication runtime role (`auth_app_user`),
-- revocation of all auth function EXECUTE privileges from `app_user`,
-- database-level ADMIN actor verification in `auth_create_institute_user`,
-- and multi-institute login membership lookup.
--
-- Role separation architecture:
--   - `app_user`: CRM business runtime role. Zero direct auth table access,
--     zero EXECUTE on auth_* functions, not a member of auth_executor or auth_app_user.
--   - `auth_executor`: NOLOGIN, NOSUPERUSER, NOBYPASSRLS, NOINHERIT owner of
--     auth_* SECURITY DEFINER functions. Holds SELECT, INSERT, UPDATE on the 4
--     auth tables only. Never granted to app_user or auth_app_user.
--   - `auth_app_user`: Dedicated LOGIN runtime role for AUTH_DATABASE_URL.
--     Zero direct auth table access, zero business table access, not a member
--     of app_user or auth_executor. Granted EXECUTE only on approved auth_*
--     SECURITY DEFINER functions. Created without a default password (cannot
--     authenticate until a strong password is set via staging bootstrap or
--     environment provisioning).

-- ---------------------------------------------------------------------------
-- 1. Create dedicated auth_app_user runtime role (idempotent, no default password)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'auth_app_user'
    ) THEN
        CREATE ROLE auth_app_user
            LOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOBYPASSRLS;
    END IF;

    -- Ensure migration principal can transfer function ownership to auth_executor on RDS.
    EXECUTE format('GRANT auth_executor TO %I', current_user);

    -- Allow auth_app_user to connect to the current database and resolve public schema.
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO auth_app_user', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO auth_app_user;

-- Explicitly ensure auth_app_user has NO direct table privileges on auth tables.
REVOKE ALL ON TABLE public.users FROM auth_app_user;
REVOKE ALL ON TABLE public.institute_memberships FROM auth_app_user;
REVOKE ALL ON TABLE public.auth_sessions FROM auth_app_user;
REVOKE ALL ON TABLE public.auth_refresh_tokens FROM auth_app_user;

-- ---------------------------------------------------------------------------
-- 2. Revoke ALL auth_* function EXECUTE privileges from app_user and PUBLIC
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.auth_find_user_for_login(TEXT) FROM app_user, PUBLIC;
REVOKE ALL ON FUNCTION public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT) FROM app_user, PUBLIC;
REVOKE ALL ON FUNCTION public.auth_validate_active_session(UUID, UUID) FROM app_user, PUBLIC;
REVOKE ALL ON FUNCTION public.auth_rotate_refresh_token(CHAR(64), CHAR(64), TIMESTAMPTZ) FROM app_user, PUBLIC;
REVOKE ALL ON FUNCTION public.auth_revoke_session(UUID, CHAR(64), TEXT) FROM app_user, PUBLIC;

-- Remove the old migration-005 signature that accepted an arbitrary caller-supplied
-- institute_id without database-level actor session & ADMIN verification.
DROP FUNCTION IF EXISTS public.auth_create_institute_user(UUID, TEXT, TEXT, TEXT, TEXT);

-- ---------------------------------------------------------------------------
-- 3. Update auth_find_user_for_login to return all active memberships for
--    multi-institute login selection (only exposed to caller after Argon2id
--    password verification in the authentication service).
-- ---------------------------------------------------------------------------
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
    ORDER BY m.created_at ASC;
$$;

ALTER FUNCTION public.auth_find_user_for_login(TEXT)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_find_user_for_login(TEXT) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_find_user_for_login(TEXT) TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 4. Harden auth_create_session input validation & restrict to auth_app_user
-- ---------------------------------------------------------------------------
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
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Invalid refresh token hash format';
    END IF;

    IF p_expires_at IS NULL OR p_expires_at <= now() THEN
        RAISE EXCEPTION 'Session expiration must be in the future';
    END IF;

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
REVOKE ALL ON FUNCTION public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT) TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 5. Database-level ADMIN actor verification in auth_create_institute_user
--    Never accepts a caller-supplied target institute_id; derives it strictly
--    from the verified active ADMIN actor session in PostgreSQL.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_create_institute_user(
    p_actor_session_id UUID,
    p_actor_user_id UUID,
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
    v_actor_institute_id UUID;
    v_actor_role VARCHAR(20);
    v_user_id UUID;
    v_email VARCHAR(255);
    v_full_name VARCHAR(150);
    v_membership_id UUID;
    v_inst_id UUID;
    v_role VARCHAR(20);
BEGIN
    IF p_actor_session_id IS NULL OR p_actor_user_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: actor session and user are required'
            USING ERRCODE = '42501';
    END IF;

    -- Verify active session, active user, and active membership in PostgreSQL.
    SELECT m.institute_id, m.role
      INTO v_actor_institute_id, v_actor_role
      FROM public.auth_sessions s
      JOIN public.users u
        ON u.id = s.user_id
      JOIN public.institute_memberships m
        ON m.id = s.membership_id
       AND m.user_id = u.id
       AND m.institute_id = s.institute_id
     WHERE s.id = p_actor_session_id
       AND s.user_id = p_actor_user_id
       AND s.revoked_at IS NULL
       AND s.expires_at > now()
       AND u.is_active = true
       AND m.is_active = true
     LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unauthorized: invalid, expired, or revoked actor session'
            USING ERRCODE = '42501';
    END IF;

    IF v_actor_role <> 'ADMIN' THEN
        RAISE EXCEPTION 'Forbidden: active ADMIN membership required to provision users'
            USING ERRCODE = '42501';
    END IF;

    IF p_role IS NULL OR p_role NOT IN ('ADMIN', 'STAFF', 'VIEWER') THEN
        RAISE EXCEPTION 'Invalid role: %', COALESCE(p_role, '<null>');
    END IF;

    IF p_email IS NULL OR length(btrim(p_email)) < 3 THEN
        RAISE EXCEPTION 'Valid email is required';
    END IF;

    IF p_full_name IS NULL OR length(btrim(p_full_name)) < 2 THEN
        RAISE EXCEPTION 'Valid full_name is required';
    END IF;

    IF p_password_hash IS NULL OR p_password_hash !~ '^\$argon2id\$' THEN
        RAISE EXCEPTION 'Password hash must be an Argon2id hash';
    END IF;

    INSERT INTO public.users (email, full_name, password_hash)
    VALUES (lower(btrim(p_email)), left(btrim(p_full_name), 150), p_password_hash)
    RETURNING users.id, users.email, users.full_name
      INTO v_user_id, v_email, v_full_name;

    INSERT INTO public.institute_memberships (user_id, institute_id, role)
    VALUES (v_user_id, v_actor_institute_id, p_role)
    RETURNING institute_memberships.id, institute_memberships.institute_id, institute_memberships.role
      INTO v_membership_id, v_inst_id, v_role;

    RETURN QUERY SELECT v_user_id, v_email, v_full_name, v_inst_id, v_membership_id, v_role;
END;
$$;

ALTER FUNCTION public.auth_create_institute_user(UUID, UUID, TEXT, TEXT, TEXT, TEXT)
    OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_create_institute_user(UUID, UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_create_institute_user(UUID, UUID, TEXT, TEXT, TEXT, TEXT) TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 6. Grant EXECUTE on the remaining approved auth_* functions to auth_app_user only
-- ---------------------------------------------------------------------------
GRANT EXECUTE ON FUNCTION public.auth_validate_active_session(UUID, UUID) TO auth_app_user;
GRANT EXECUTE ON FUNCTION public.auth_rotate_refresh_token(CHAR(64), CHAR(64), TIMESTAMPTZ) TO auth_app_user;
GRANT EXECUTE ON FUNCTION public.auth_revoke_session(UUID, CHAR(64), TEXT) TO auth_app_user;

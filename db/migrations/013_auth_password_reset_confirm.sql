-- Migration 013: Atomic password-reset confirmation, credential-version epoch,
-- and unified per-user advisory-lock serialization across all auth mutators
-- (Login Part 3.4)
--
-- Security & concurrency architecture:
--   - Adds `public.users.password_version BIGINT NOT NULL DEFAULT 1 CHECK (password_version >= 1)`.
--     Password reset increments `password_version` atomically with `password_hash`.
--   - Adds internal `public.auth_lock_user_credentials(p_user_id UUID)` acquiring
--     `pg_advisory_xact_lock(hashtextextended('auth_user_cred:' || p_user_id::TEXT, 0))`.
--     Every authentication mutator touching `users`, `auth_password_resets`,
--     `auth_refresh_tokens`, `auth_sessions`, or `auth_login_challenges` acquires this
--     root transaction-scoped advisory lock FIRST before any row lock or DML, preventing
--     all AB/BA deadlocks and guaranteeing single-pass complete revocation.
--   - Replaces `auth_create_session` and `auth_create_login_challenge` with mandatory
--     `p_expected_password_version BIGINT` (no default, rejects NULL/<1/stale with
--     dedicated SQLSTATE 'P0401'), and drops the obsolete overloads without CASCADE.
--   - Adds `public.auth_complete_password_reset(p_token_hash TEXT, p_password_hash TEXT)`
--     to atomically revalidate and consume the reset token, update `password_hash` and
--     `password_version`, and revoke all refresh tokens, sessions across all institutes,
--     and pending login challenges for the user.
--   - Preserves `auth_executor` ownership, `SECURITY DEFINER`, `SET search_path = pg_catalog, pg_temp`,
--     `ENABLE`/`FORCE ROW LEVEL SECURITY` on `auth_password_resets`, and least-privilege grants.
--   - Idempotent and Amazon RDS PostgreSQL compatible.

-- ---------------------------------------------------------------------------
-- 1. RDS ownership preamble
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  EXECUTE format('GRANT auth_executor TO %I', current_user);
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Credential version epoch on public.users
-- ---------------------------------------------------------------------------
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS password_version BIGINT NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.users'::regclass
       AND conname = 'chk_users_password_version_positive'
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT chk_users_password_version_positive
      CHECK (password_version >= 1);
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 3. Internal per-user transaction-scoped advisory lock helper
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_lock_user_credentials(
  p_user_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'User ID is required for credential locking';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('auth_user_cred:' || p_user_id::TEXT, 0)
  );
END;
$$;

ALTER FUNCTION public.auth_lock_user_credentials(UUID)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_lock_user_credentials(UUID)
  FROM PUBLIC, app_user, auth_app_user;

-- ---------------------------------------------------------------------------
-- 4. Drop obsolete signatures (safe: no dependent views or triggers)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.auth_find_user_for_login(TEXT);
DROP FUNCTION IF EXISTS public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.auth_create_login_challenge(UUID, CHAR(64), UUID[], TIMESTAMPTZ);

-- ---------------------------------------------------------------------------
-- 5. Update auth_find_user_for_login to return password_version
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.auth_find_user_for_login(p_email TEXT)
RETURNS TABLE (
  user_id UUID,
  email VARCHAR(255),
  full_name VARCHAR(150),
  password_hash TEXT,
  password_version BIGINT,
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
    u.password_version,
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
REVOKE ALL ON FUNCTION public.auth_find_user_for_login(TEXT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_find_user_for_login(TEXT)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 6. Update auth_create_session with advisory lock + mandatory password_version
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_create_session(
  p_user_id UUID,
  p_institute_id UUID,
  p_membership_id UUID,
  p_token_hash CHAR(64),
  p_expires_at TIMESTAMPTZ,
  p_user_agent TEXT,
  p_ip_address TEXT,
  p_expected_password_version BIGINT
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
  v_actual_version BIGINT;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'User ID is required for session creation';
  END IF;

  IF p_expected_password_version IS NULL OR p_expected_password_version < 1 THEN
    RAISE EXCEPTION 'Expected password version is required'
      USING ERRCODE = 'P0401';
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid refresh token hash format';
  END IF;

  IF p_expires_at IS NULL OR p_expires_at <= now() THEN
    RAISE EXCEPTION 'Session expiration must be in the future';
  END IF;

  PERFORM public.auth_lock_user_credentials(p_user_id);

  SELECT u.password_version
    INTO v_actual_version
    FROM public.users u
    JOIN public.institute_memberships m
      ON m.user_id = u.id
   WHERE u.id = p_user_id
     AND u.is_active = true
     AND m.id = p_membership_id
     AND m.institute_id = p_institute_id
     AND m.is_active = true
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid or inactive user membership for session creation';
  END IF;

  IF v_actual_version <> p_expected_password_version THEN
    RAISE EXCEPTION 'Stale credentials: password version mismatch'
      USING ERRCODE = 'P0401';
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

ALTER FUNCTION public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT, BIGINT)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT, BIGINT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_create_session(UUID, UUID, UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT, BIGINT)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 7. Update auth_create_login_challenge with advisory lock + mandatory password_version
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_create_login_challenge(
  p_user_id UUID,
  p_challenge_hash CHAR(64),
  p_allowed_institute_ids UUID[],
  p_expires_at TIMESTAMPTZ,
  p_expected_password_version BIGINT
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
  v_valid_count INTEGER;
  v_actual_version BIGINT;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'User ID is required for login challenge';
  END IF;

  IF p_expected_password_version IS NULL OR p_expected_password_version < 1 THEN
    RAISE EXCEPTION 'Expected password version is required'
      USING ERRCODE = 'P0401';
  END IF;

  IF p_challenge_hash IS NULL OR p_challenge_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid login challenge hash format';
  END IF;

  IF p_expires_at IS NULL OR p_expires_at <= v_now THEN
    RAISE EXCEPTION 'Login challenge expiration must be in the future';
  END IF;

  IF p_expires_at > v_now + INTERVAL '5 minutes' THEN
    RAISE EXCEPTION 'Login challenge expiration cannot exceed 5 minutes';
  END IF;

  IF p_allowed_institute_ids IS NULL OR array_length(p_allowed_institute_ids, 1) < 2 THEN
    RAISE EXCEPTION 'Login challenge requires at least 2 institutes';
  END IF;

  PERFORM public.auth_lock_user_credentials(p_user_id);

  SELECT u.password_version
    INTO v_actual_version
    FROM public.users u
   WHERE u.id = p_user_id
     AND u.is_active = true
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active user required for login challenge';
  END IF;

  IF v_actual_version <> p_expected_password_version THEN
    RAISE EXCEPTION 'Stale credentials: password version mismatch'
      USING ERRCODE = 'P0401';
  END IF;

  SELECT COUNT(DISTINCT m.institute_id)
    INTO v_valid_count
    FROM public.institute_memberships m
   WHERE m.user_id = p_user_id
     AND m.is_active = true
     AND m.institute_id = ANY(p_allowed_institute_ids);

  IF v_valid_count <> array_length(p_allowed_institute_ids, 1) THEN
    RAISE EXCEPTION 'Allowed institutes must match active memberships of the user';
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

ALTER FUNCTION public.auth_create_login_challenge(UUID, CHAR(64), UUID[], TIMESTAMPTZ, BIGINT)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_create_login_challenge(UUID, CHAR(64), UUID[], TIMESTAMPTZ, BIGINT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_create_login_challenge(UUID, CHAR(64), UUID[], TIMESTAMPTZ, BIGINT)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 8. Update auth_consume_login_challenge to acquire per-user advisory lock first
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
  v_user_id UUID;
  v_ch RECORD;
  v_mem RECORD;
  v_session_id UUID;
  v_family_id UUID;
BEGIN
  IF p_challenge_hash IS NULL OR p_challenge_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'invalid'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
    RETURN;
  END IF;

  -- Lock-free user_id lookup so we acquire the root per-user advisory lock first
  SELECT c.user_id
    INTO v_user_id
    FROM public.auth_login_challenges c
   WHERE c.challenge_hash = p_challenge_hash
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20);
    RETURN;
  END IF;

  PERFORM public.auth_lock_user_credentials(v_user_id);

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

  UPDATE public.auth_login_challenges
     SET consumed_at = v_now
   WHERE id = v_ch.id;

  UPDATE public.auth_login_challenges
     SET revoked_at = COALESCE(revoked_at, v_now)
   WHERE auth_login_challenges.user_id = v_ch.user_id
     AND id <> v_ch.id
     AND consumed_at IS NULL
     AND revoked_at IS NULL;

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
REVOKE ALL ON FUNCTION public.auth_consume_login_challenge(CHAR(64), UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_consume_login_challenge(CHAR(64), UUID, CHAR(64), TIMESTAMPTZ, TEXT, TEXT)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 9. Update auth_rotate_refresh_token to acquire per-user advisory lock first
-- ---------------------------------------------------------------------------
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
  v_user_id UUID;
  v_rec RECORD;
  v_new_token_id UUID;
BEGIN
  -- Lock-free user_id lookup so we acquire the root per-user advisory lock first
  SELECT s.user_id
    INTO v_user_id
    FROM public.auth_refresh_tokens t
    JOIN public.auth_sessions s
      ON s.id = t.session_id
   WHERE t.token_hash = p_token_hash
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::TEXT, NULL::UUID, NULL::VARCHAR(255), NULL::VARCHAR(150), NULL::UUID, NULL::UUID, NULL::VARCHAR(20), NULL::UUID;
    RETURN;
  END IF;

  PERFORM public.auth_lock_user_credentials(v_user_id);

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
REVOKE ALL ON FUNCTION public.auth_rotate_refresh_token(CHAR(64), CHAR(64), TIMESTAMPTZ)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_rotate_refresh_token(CHAR(64), CHAR(64), TIMESTAMPTZ)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 10. Update auth_revoke_session to acquire per-user advisory lock first
-- ---------------------------------------------------------------------------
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
  v_user_id UUID;
  v_family_id UUID;
BEGIN
  -- Lock-free resolution of (session_id, user_id) before acquiring advisory lock
  IF v_session_id IS NOT NULL THEN
    SELECT s.user_id
      INTO v_user_id
      FROM public.auth_sessions s
     WHERE s.id = v_session_id
     LIMIT 1;
  ELSIF p_token_hash IS NOT NULL THEN
    SELECT s.id, s.user_id
      INTO v_session_id, v_user_id
      FROM public.auth_refresh_tokens t
      JOIN public.auth_sessions s
        ON s.id = t.session_id
     WHERE t.token_hash = p_token_hash
     LIMIT 1;
  END IF;

  IF v_session_id IS NULL OR v_user_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM public.auth_lock_user_credentials(v_user_id);

  SELECT s.family_id
    INTO v_family_id
    FROM public.auth_sessions s
   WHERE s.id = v_session_id
     AND s.user_id = v_user_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_family_id IS NOT NULL THEN
    UPDATE public.auth_refresh_tokens
       SET revoked_at = COALESCE(revoked_at, now())
     WHERE family_id = v_family_id;
  END IF;

  UPDATE public.auth_sessions
     SET revoked_at = COALESCE(revoked_at, now()),
         revoked_reason = COALESCE(revoked_reason, left(COALESCE(p_reason, 'logout'), 100))
   WHERE id = v_session_id;
END;
$$;

ALTER FUNCTION public.auth_revoke_session(UUID, CHAR(64), TEXT)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_revoke_session(UUID, CHAR(64), TEXT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_revoke_session(UUID, CHAR(64), TEXT)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 11. Update auth_create_password_reset & auth_revoke_password_reset with lock
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_create_password_reset(
  p_email TEXT,
  p_token_hash TEXT,
  p_ttl_seconds INTEGER DEFAULT 86400
)
RETURNS TABLE (
  reset_id UUID,
  user_id UUID,
  email VARCHAR(255),
  created_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_email VARCHAR(255);
  v_user_id UUID;
  v_user RECORD;
  v_expires_at TIMESTAMPTZ;
  v_reset RECORD;
BEGIN
  v_email := lower(btrim(COALESCE(p_email, '')));
  IF length(v_email) < 3 OR length(v_email) > 255 OR v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' THEN
    RAISE EXCEPTION 'Invalid password reset email format';
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid password reset token hash format';
  END IF;

  IF p_ttl_seconds IS NULL OR p_ttl_seconds < 60 OR p_ttl_seconds > 86400 THEN
    RAISE EXCEPTION 'Password reset TTL must be between 60 and 86400 seconds';
  END IF;

  -- Lock-free user_id lookup before acquiring root per-user advisory lock
  SELECT u.id
    INTO v_user_id
    FROM public.users u
   WHERE u.email = v_email
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM public.auth_lock_user_credentials(v_user_id);

  SELECT u.id, u.email, u.is_active
    INTO v_user
    FROM public.users u
   WHERE u.id = v_user_id
   FOR UPDATE;

  IF NOT FOUND OR NOT v_user.is_active THEN
    RETURN;
  END IF;

  PERFORM set_config('app.password_reset_user_id', v_user.id::TEXT, true);

  UPDATE public.auth_password_resets
     SET revoked_at = v_now
   WHERE auth_password_resets.user_id = v_user.id
     AND auth_password_resets.consumed_at IS NULL
     AND auth_password_resets.revoked_at IS NULL;

  v_expires_at := v_now + make_interval(secs => p_ttl_seconds);

  INSERT INTO public.auth_password_resets (
    user_id,
    token_hash,
    created_at,
    expires_at
  ) VALUES (
    v_user.id,
    p_token_hash,
    v_now,
    v_expires_at
  )
  RETURNING
    auth_password_resets.id,
    auth_password_resets.user_id,
    auth_password_resets.created_at,
    auth_password_resets.expires_at
  INTO v_reset;

  PERFORM set_config('app.password_reset_user_id', '', true);

  RETURN QUERY SELECT
    v_reset.id,
    v_reset.user_id,
    v_user.email,
    v_reset.created_at,
    v_reset.expires_at;
END;
$$;

ALTER FUNCTION public.auth_create_password_reset(TEXT, TEXT, INTEGER)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_create_password_reset(TEXT, TEXT, INTEGER)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_create_password_reset(TEXT, TEXT, INTEGER)
  TO auth_app_user;

CREATE OR REPLACE FUNCTION public.auth_revoke_password_reset(
  p_reset_id UUID,
  p_user_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_rows INTEGER := 0;
BEGIN
  IF p_reset_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'Reset ID and user ID are required';
  END IF;

  PERFORM public.auth_lock_user_credentials(p_user_id);

  PERFORM set_config('app.password_reset_user_id', p_user_id::TEXT, true);

  UPDATE public.auth_password_resets
     SET revoked_at = now()
   WHERE id = p_reset_id
     AND user_id = p_user_id
     AND consumed_at IS NULL
     AND revoked_at IS NULL;

  GET DIAGNOSTICS v_rows = ROW_COUNT;

  PERFORM set_config('app.password_reset_user_id', '', true);

  RETURN v_rows = 1;
END;
$$;

ALTER FUNCTION public.auth_revoke_password_reset(UUID, UUID)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_revoke_password_reset(UUID, UUID)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_revoke_password_reset(UUID, UUID)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 12. Atomic password-reset confirmation & account-wide credential revocation
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_complete_password_reset(
  p_token_hash TEXT,
  p_password_hash TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_user_id UUID;
  v_user RECORD;
  v_reset RECORD;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid password reset token hash format';
  END IF;

  IF p_password_hash IS NULL
     OR length(p_password_hash) < 20
     OR left(p_password_hash, 10) <> '$argon2id$' THEN
    RAISE EXCEPTION 'Invalid password hash format';
  END IF;

  -- Lock-free token -> user_id lookup through dedicated FORCE RLS lookup role
  v_user_id := public.auth_resolve_password_reset_user(p_token_hash);
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Invalid or expired password reset token'
      USING ERRCODE = 'P0002';
  END IF;

  -- Acquire root per-user advisory lock BEFORE any row locks or DML
  PERFORM public.auth_lock_user_credentials(v_user_id);

  PERFORM set_config('app.password_reset_user_id', v_user_id::TEXT, true);

  -- Lock user row first (consistent with auth_create_password_reset)
  SELECT u.id, u.is_active
    INTO v_user
    FROM public.users u
   WHERE u.id = v_user_id
   FOR UPDATE;

  IF NOT FOUND OR NOT v_user.is_active THEN
    PERFORM set_config('app.password_reset_user_id', '', true);
    RAISE EXCEPTION 'Invalid or expired password reset token'
      USING ERRCODE = 'P0002';
  END IF;

  -- Lock reset row second and revalidate ownership, expiry, consumption, revocation
  SELECT r.id, r.user_id, r.expires_at, r.consumed_at, r.revoked_at
    INTO v_reset
    FROM public.auth_password_resets r
   WHERE r.token_hash = p_token_hash
     AND r.user_id = v_user.id
   FOR UPDATE;

  IF NOT FOUND
     OR v_reset.consumed_at IS NOT NULL
     OR v_reset.revoked_at IS NOT NULL
     OR v_reset.expires_at <= v_now THEN
    PERFORM set_config('app.password_reset_user_id', '', true);
    RAISE EXCEPTION 'Invalid or expired password reset token'
      USING ERRCODE = 'P0002';
  END IF;

  -- Atomically replace password hash and increment credential version epoch
  UPDATE public.users
     SET password_hash = p_password_hash,
         password_version = password_version + 1,
         updated_at = v_now
   WHERE id = v_user.id;

  -- Consume exact reset token
  UPDATE public.auth_password_resets
     SET consumed_at = v_now
   WHERE id = v_reset.id
     AND user_id = v_user.id
     AND consumed_at IS NULL
     AND revoked_at IS NULL;

  IF NOT FOUND THEN
    PERFORM set_config('app.password_reset_user_id', '', true);
    RAISE EXCEPTION 'Invalid or expired password reset token'
      USING ERRCODE = 'P0002';
  END IF;

  -- Revoke any other active reset tokens for this account
  UPDATE public.auth_password_resets
     SET revoked_at = v_now
   WHERE user_id = v_user.id
     AND id <> v_reset.id
     AND consumed_at IS NULL
     AND revoked_at IS NULL;

  -- Single-pass account-wide revocation of all refresh tokens across all families
  UPDATE public.auth_refresh_tokens
     SET revoked_at = COALESCE(revoked_at, v_now)
   WHERE (
           session_id IN (SELECT id FROM public.auth_sessions WHERE user_id = v_user.id)
           OR family_id IN (SELECT family_id FROM public.auth_sessions WHERE user_id = v_user.id)
         )
     AND revoked_at IS NULL;

  -- Account-wide revocation of all active sessions across every institute
  UPDATE public.auth_sessions
     SET revoked_at = COALESCE(revoked_at, v_now),
         revoked_reason = COALESCE(revoked_reason, 'password_reset')
   WHERE user_id = v_user.id
     AND revoked_at IS NULL;

  -- Revoke all pending multi-institute login challenges for this account
  UPDATE public.auth_login_challenges
     SET revoked_at = COALESCE(revoked_at, v_now)
   WHERE user_id = v_user.id
     AND consumed_at IS NULL
     AND revoked_at IS NULL;

  PERFORM set_config('app.password_reset_user_id', '', true);

  RETURN true;
END;
$$;

ALTER FUNCTION public.auth_complete_password_reset(TEXT, TEXT)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_complete_password_reset(TEXT, TEXT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_complete_password_reset(TEXT, TEXT)
  TO auth_app_user;

-- Migration 011: Secure RLS invitation lookup, validation, and atomic acceptance (Login Part 3.2)
--
-- Security architecture (Option A — Dedicated Token-Hash Lookup Role):
--   - `auth_invitation_lookup` is NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE,
--     NOINHERIT, NOBYPASSRLS.
--   - `auth_invitation_lookup` receives ONLY column-level SELECT (id, institute_id, token_hash)
--     on `public.auth_invitations`, guarded by a dedicated single-row RLS SELECT policy
--     (`inv_token_hash_lookup`) matching `token_hash = app.invitation_token_hash`.
--   - `public.auth_invitations` retains ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY,
--     and `inst_isolation` unchanged. Neither `app_user` nor `auth_app_user` gets direct access.
--   - `public.auth_resolve_invitation_institute(p_token_hash TEXT)` is owned by
--     `auth_invitation_lookup`, SECURITY DEFINER, pinned to `SET search_path = pg_catalog, pg_temp`,
--     and executable ONLY by `auth_executor`. It resolves only the exact matching `institute_id`
--     and clears `app.invitation_token_hash` before returning.
--   - `auth_validate_invitation`, `auth_accept_invitation_new_user`, and
--     `auth_accept_invitation_existing_user` are owned by `auth_executor`, SECURITY DEFINER,
--     pinned to `SET search_path = pg_catalog, pg_temp`, and executable ONLY by `auth_app_user`.
--   - Every acceptance locks the invitation row with `SELECT ... FOR UPDATE`, sets
--     transaction-local `app.institute_id`, verifies expiry/revocation/consumption, and
--     atomically creates user/membership + updates `consumed_at` with `WHERE consumed_at IS NULL`.
--   - Existing accounts can NEVER have their passwords overwritten via unauthenticated acceptance.
--   - Idempotent and Amazon RDS PostgreSQL compatible.

-- ---------------------------------------------------------------------------
-- 1. Dedicated restricted lookup role (idempotent, RDS-compatible)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'auth_invitation_lookup'
  ) THEN
    CREATE ROLE auth_invitation_lookup
      NOLOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS;
  END IF;

  -- Ensure migration principal can transfer function ownership on Amazon RDS.
  EXECUTE format('GRANT auth_executor TO %I', current_user);
  EXECUTE format('GRANT auth_invitation_lookup TO %I', current_user);
END
$$;

GRANT USAGE ON SCHEMA public TO auth_invitation_lookup;

-- Column-level SELECT only for token-hash -> institute_id resolution
REVOKE ALL ON TABLE public.auth_invitations FROM auth_invitation_lookup;
GRANT SELECT (id, institute_id, token_hash)
  ON TABLE public.auth_invitations
  TO auth_invitation_lookup;

-- Preserve FORCE RLS and add single-row SELECT policy scoped strictly to auth_invitation_lookup
ALTER TABLE public.auth_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_invitations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS inv_token_hash_lookup ON public.auth_invitations;
CREATE POLICY inv_token_hash_lookup ON public.auth_invitations
  FOR SELECT
  TO auth_invitation_lookup
  USING (
    token_hash = NULLIF(current_setting('app.invitation_token_hash', true), '')
  );

-- Ensure runtime roles remain completely blocked from direct table access
REVOKE ALL ON TABLE public.auth_invitations FROM PUBLIC, app_user, auth_app_user;

-- ---------------------------------------------------------------------------
-- 2. Internal helper: resolve institute_id for exact SHA-256 token_hash only
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_resolve_invitation_institute(
  p_token_hash TEXT
)
RETURNS UUID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_institute_id UUID;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid invitation token hash format';
  END IF;

  PERFORM set_config('app.invitation_token_hash', p_token_hash, true);

  SELECT i.institute_id
    INTO v_institute_id
    FROM public.auth_invitations i
   WHERE i.token_hash = p_token_hash
   LIMIT 1;

  PERFORM set_config('app.invitation_token_hash', '', true);

  RETURN v_institute_id;
END;
$$;

ALTER FUNCTION public.auth_resolve_invitation_institute(TEXT)
  OWNER TO auth_invitation_lookup;
REVOKE ALL ON FUNCTION public.auth_resolve_invitation_institute(TEXT)
  FROM PUBLIC, app_user, auth_app_user;
GRANT EXECUTE ON FUNCTION public.auth_resolve_invitation_institute(TEXT)
  TO auth_executor;

-- ---------------------------------------------------------------------------
-- 3. Non-consuming invitation validation
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_validate_invitation(
  p_token_hash TEXT
)
RETURNS TABLE (
  invitation_id UUID,
  institute_id UUID,
  email VARCHAR(255),
  role VARCHAR(20),
  expires_at TIMESTAMPTZ,
  user_exists BOOLEAN
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_institute_id UUID;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid invitation token hash format';
  END IF;

  v_institute_id := public.auth_resolve_invitation_institute(p_token_hash);
  IF v_institute_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM set_config('app.institute_id', v_institute_id::TEXT, true);

  RETURN QUERY
  SELECT
    i.id AS invitation_id,
    i.institute_id,
    i.email,
    i.role,
    i.expires_at,
    EXISTS (
      SELECT 1
        FROM public.users u
       WHERE u.email = i.email
    ) AS user_exists
  FROM public.auth_invitations i
  WHERE i.token_hash = p_token_hash
    AND i.consumed_at IS NULL
    AND i.revoked_at IS NULL
    AND i.expires_at > v_now
  LIMIT 1;
END;
$$;

ALTER FUNCTION public.auth_validate_invitation(TEXT)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_validate_invitation(TEXT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_validate_invitation(TEXT)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 4. Atomic new-user invitation acceptance (rejects existing accounts with 23505)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_accept_invitation_new_user(
  p_token_hash TEXT,
  p_full_name TEXT,
  p_password_hash TEXT
)
RETURNS TABLE (
  user_id UUID,
  membership_id UUID,
  institute_id UUID,
  email VARCHAR(255),
  full_name VARCHAR(150),
  role VARCHAR(20)
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_institute_id UUID;
  v_inv RECORD;
  v_full_name VARCHAR(150);
  v_user_id UUID;
  v_membership_id UUID;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid invitation token hash format';
  END IF;

  IF p_password_hash IS NULL
     OR length(p_password_hash) < 20
     OR left(p_password_hash, 10) <> '$argon2id$' THEN
    RAISE EXCEPTION 'Invalid password hash format';
  END IF;

  v_institute_id := public.auth_resolve_invitation_institute(p_token_hash);
  IF v_institute_id IS NULL THEN
    RAISE EXCEPTION 'Invitation is invalid or expired'
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM set_config('app.institute_id', v_institute_id::TEXT, true);

  SELECT
    i.id,
    i.institute_id,
    i.email,
    i.role,
    i.expires_at,
    i.consumed_at,
    i.revoked_at
  INTO v_inv
  FROM public.auth_invitations i
  WHERE i.token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND
     OR v_inv.consumed_at IS NOT NULL
     OR v_inv.revoked_at IS NOT NULL
     OR v_inv.expires_at <= v_now THEN
    RAISE EXCEPTION 'Invitation is invalid or expired'
      USING ERRCODE = 'P0002';
  END IF;

  -- Existing accounts must NEVER have their password overwritten via unauthenticated flow.
  IF EXISTS (
    SELECT 1 FROM public.users u WHERE u.email = v_inv.email
  ) THEN
    RAISE EXCEPTION 'Account already exists for this email'
      USING ERRCODE = '23505';
  END IF;

  v_full_name := left(btrim(COALESCE(p_full_name, '')), 150);
  IF length(v_full_name) = 0 THEN
    v_full_name := left(split_part(v_inv.email, '@', 1), 150);
  END IF;

  INSERT INTO public.users (email, full_name, password_hash, is_active)
  VALUES (v_inv.email, v_full_name, p_password_hash, true)
  RETURNING id INTO v_user_id;

  INSERT INTO public.institute_memberships (user_id, institute_id, role, is_active)
  VALUES (v_user_id, v_inv.institute_id, v_inv.role, true)
  RETURNING id INTO v_membership_id;

  UPDATE public.auth_invitations
     SET consumed_at = v_now,
         consumed_by_user_id = v_user_id
   WHERE id = v_inv.id
     AND consumed_at IS NULL
     AND revoked_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation is invalid or expired'
      USING ERRCODE = 'P0002';
  END IF;

  RETURN QUERY SELECT
    v_user_id,
    v_membership_id,
    v_inv.institute_id,
    v_inv.email,
    v_full_name,
    v_inv.role;
END;
$$;

ALTER FUNCTION public.auth_accept_invitation_new_user(TEXT, TEXT, TEXT)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_accept_invitation_new_user(TEXT, TEXT, TEXT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_accept_invitation_new_user(TEXT, TEXT, TEXT)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 5. Atomic existing-user authenticated invitation acceptance
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_accept_invitation_existing_user(
  p_actor_session_id UUID,
  p_actor_user_id UUID,
  p_token_hash TEXT
)
RETURNS TABLE (
  user_id UUID,
  membership_id UUID,
  institute_id UUID,
  email VARCHAR(255),
  full_name VARCHAR(150),
  role VARCHAR(20)
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_actor RECORD;
  v_institute_id UUID;
  v_inv RECORD;
  v_existing_membership RECORD;
  v_membership_id UUID;
BEGIN
  IF p_actor_session_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'Forbidden: active session required to accept invitation'
      USING ERRCODE = '42501';
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid invitation token hash format';
  END IF;

  -- Verify active authenticated session live in PostgreSQL
  SELECT u.id AS user_id, u.email, u.full_name
    INTO v_actor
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
     AND s.expires_at > v_now
     AND u.is_active = true
     AND m.is_active = true
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Forbidden: active session required to accept invitation'
      USING ERRCODE = '42501';
  END IF;

  v_institute_id := public.auth_resolve_invitation_institute(p_token_hash);
  IF v_institute_id IS NULL THEN
    RAISE EXCEPTION 'Invitation is invalid or expired'
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM set_config('app.institute_id', v_institute_id::TEXT, true);

  SELECT
    i.id,
    i.institute_id,
    i.email,
    i.role,
    i.expires_at,
    i.consumed_at,
    i.revoked_at
  INTO v_inv
  FROM public.auth_invitations i
  WHERE i.token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND
     OR v_inv.consumed_at IS NOT NULL
     OR v_inv.revoked_at IS NOT NULL
     OR v_inv.expires_at <= v_now THEN
    RAISE EXCEPTION 'Invitation is invalid or expired'
      USING ERRCODE = 'P0002';
  END IF;

  -- Authenticated user's normalized email MUST match the invitation email
  IF lower(btrim(v_actor.email)) <> lower(btrim(v_inv.email)) THEN
    RAISE EXCEPTION 'Forbidden: invitation email does not match authenticated user'
      USING ERRCODE = '42501';
  END IF;

  -- Check existing membership in target institute (row-locked)
  SELECT m.id, m.is_active
    INTO v_existing_membership
    FROM public.institute_memberships m
   WHERE m.user_id = v_actor.user_id
     AND m.institute_id = v_inv.institute_id
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing_membership.is_active THEN
      RAISE EXCEPTION 'User is already an active member of this institute'
        USING ERRCODE = '23505';
    END IF;

    UPDATE public.institute_memberships
       SET role = v_inv.role,
           is_active = true,
           updated_at = v_now
     WHERE id = v_existing_membership.id
     RETURNING id INTO v_membership_id;
  ELSE
    INSERT INTO public.institute_memberships (user_id, institute_id, role, is_active)
    VALUES (v_actor.user_id, v_inv.institute_id, v_inv.role, true)
    RETURNING id INTO v_membership_id;
  END IF;

  UPDATE public.auth_invitations
     SET consumed_at = v_now,
         consumed_by_user_id = v_actor.user_id
   WHERE id = v_inv.id
     AND consumed_at IS NULL
     AND revoked_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation is invalid or expired'
      USING ERRCODE = 'P0002';
  END IF;

  RETURN QUERY SELECT
    v_actor.user_id,
    v_membership_id,
    v_inv.institute_id,
    v_actor.email,
    v_actor.full_name,
    v_inv.role;
END;
$$;

ALTER FUNCTION public.auth_accept_invitation_existing_user(UUID, UUID, TEXT)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_accept_invitation_existing_user(UUID, UUID, TEXT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_accept_invitation_existing_user(UUID, UUID, TEXT)
  TO auth_app_user;

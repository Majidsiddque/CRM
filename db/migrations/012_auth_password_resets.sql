-- Migration 012: Global account password-reset table, FORCE RLS lookup architecture,
-- and token creation/validation functions (Login Part 3.3A)
--
-- Security architecture:
--   - Passwords (`public.users.password_hash`) are account-global across all institutes.
--     Therefore `public.auth_password_resets` is scoped to `user_id` (not `institute_id`).
--   - Stores ONLY 64-character lowercase hex SHA-256 hashes of 256-bit CSPRNG reset tokens.
--   - `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` are enforced:
--       1. `password_reset_user_isolation` (FOR ALL TO auth_executor): restricts `auth_executor`
--          strictly to rows matching transaction-local `app.password_reset_user_id`.
--       2. `password_reset_token_hash_lookup` (FOR SELECT TO auth_password_reset_lookup):
--          restricts the dedicated lookup role strictly to the single row matching
--          transaction-local `app.password_reset_token_hash`.
--   - `auth_password_reset_lookup` is NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE,
--     NOINHERIT, NOBYPASSRLS, holding column-level SELECT (id, user_id, token_hash) only.
--   - `public.auth_resolve_password_reset_user(p_token_hash TEXT)` is owned by
--     `auth_password_reset_lookup`, SECURITY DEFINER, pinned to `SET search_path = pg_catalog, pg_temp`,
--     and executable ONLY by `auth_executor`.
--   - `public.auth_create_password_reset` and `public.auth_validate_password_reset` are owned by
--     `auth_executor`, SECURITY DEFINER, pinned to `SET search_path = pg_catalog, pg_temp`,
--     and executable ONLY by `auth_app_user`.
--   - Direct table access is revoked from PUBLIC, `app_user`, and `auth_app_user`.
--   - Idempotent and Amazon RDS PostgreSQL compatible.

-- ---------------------------------------------------------------------------
-- 1. Dedicated restricted lookup role & RDS ownership preamble (idempotent)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'auth_password_reset_lookup'
  ) THEN
    CREATE ROLE auth_password_reset_lookup
      NOLOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS;
  END IF;

  -- Ensure migration principal can transfer function ownership on Amazon RDS.
  EXECUTE format('GRANT auth_executor TO %I', current_user);
  EXECUTE format('GRANT auth_password_reset_lookup TO %I', current_user);
END
$$;

-- ---------------------------------------------------------------------------
-- 2. auth_password_resets table (account-global, SHA-256 token hashes only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_password_resets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT uq_auth_password_resets_token_hash UNIQUE (token_hash),
  CONSTRAINT chk_auth_password_resets_token_hash_hex CHECK (
    token_hash ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT chk_auth_password_resets_max_lifetime CHECK (
    expires_at > created_at
    AND expires_at <= created_at + INTERVAL '24 hours'
  ),
  CONSTRAINT chk_auth_password_resets_single_terminal CHECK (
    NOT (consumed_at IS NOT NULL AND revoked_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_auth_password_resets_user_id
  ON public.auth_password_resets (user_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_password_resets_active_user
  ON public.auth_password_resets (user_id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_auth_password_resets_expires_at
  ON public.auth_password_resets (expires_at);

-- ---------------------------------------------------------------------------
-- 3. FORCE ROW LEVEL SECURITY & least-privilege grants
-- ---------------------------------------------------------------------------
ALTER TABLE public.auth_password_resets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_password_resets FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS password_reset_user_isolation ON public.auth_password_resets;
CREATE POLICY password_reset_user_isolation ON public.auth_password_resets
  FOR ALL
  TO auth_executor
  USING (
    user_id = NULLIF(current_setting('app.password_reset_user_id', true), '')::uuid
  )
  WITH CHECK (
    user_id = NULLIF(current_setting('app.password_reset_user_id', true), '')::uuid
  );

DROP POLICY IF EXISTS password_reset_token_hash_lookup ON public.auth_password_resets;
CREATE POLICY password_reset_token_hash_lookup ON public.auth_password_resets
  FOR SELECT
  TO auth_password_reset_lookup
  USING (
    token_hash = NULLIF(current_setting('app.password_reset_token_hash', true), '')
  );

REVOKE ALL ON TABLE public.auth_password_resets FROM PUBLIC, app_user, auth_app_user;
GRANT SELECT, INSERT, UPDATE ON TABLE public.auth_password_resets TO auth_executor;

GRANT USAGE ON SCHEMA public TO auth_password_reset_lookup;
REVOKE ALL ON TABLE public.auth_password_resets FROM auth_password_reset_lookup;
GRANT SELECT (id, user_id, token_hash)
  ON TABLE public.auth_password_resets
  TO auth_password_reset_lookup;

-- ---------------------------------------------------------------------------
-- 4. Internal helper: resolve user_id for exact SHA-256 token_hash only
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_resolve_password_reset_user(
  p_token_hash TEXT
)
RETURNS UUID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user_id UUID;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid password reset token hash format';
  END IF;

  PERFORM set_config('app.password_reset_token_hash', p_token_hash, true);

  SELECT r.user_id
    INTO v_user_id
    FROM public.auth_password_resets r
   WHERE r.token_hash = p_token_hash
   LIMIT 1;

  PERFORM set_config('app.password_reset_token_hash', '', true);

  RETURN v_user_id;
END;
$$;

ALTER FUNCTION public.auth_resolve_password_reset_user(TEXT)
  OWNER TO auth_password_reset_lookup;
REVOKE ALL ON FUNCTION public.auth_resolve_password_reset_user(TEXT)
  FROM PUBLIC, app_user, auth_app_user;
GRANT EXECUTE ON FUNCTION public.auth_resolve_password_reset_user(TEXT)
  TO auth_executor;

-- ---------------------------------------------------------------------------
-- 5. Create password reset record (revokes prior active tokens atomically)
--    Returns 0 rows for nonexistent or inactive accounts without raising.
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

  -- Lock the user row to serialize concurrent reset requests for the same account.
  SELECT u.id, u.email, u.is_active
    INTO v_user
    FROM public.users u
   WHERE u.email = v_email
   FOR UPDATE;

  IF NOT FOUND OR NOT v_user.is_active THEN
    RETURN;
  END IF;

  PERFORM set_config('app.password_reset_user_id', v_user.id::TEXT, true);

  -- Atomically revoke any prior unconsumed, unrevoked reset tokens for this user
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

-- ---------------------------------------------------------------------------
-- 6. Non-consuming password reset token validation
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_validate_password_reset(
  p_token_hash TEXT
)
RETURNS TABLE (
  reset_id UUID,
  user_id UUID,
  expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_user_id UUID;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid password reset token hash format';
  END IF;

  v_user_id := public.auth_resolve_password_reset_user(p_token_hash);
  IF v_user_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM set_config('app.password_reset_user_id', v_user_id::TEXT, true);

  RETURN QUERY
  SELECT
    r.id AS reset_id,
    r.user_id,
    r.expires_at
  FROM public.auth_password_resets r
  JOIN public.users u
    ON u.id = r.user_id
  WHERE r.token_hash = p_token_hash
    AND r.consumed_at IS NULL
    AND r.revoked_at IS NULL
    AND r.expires_at > v_now
    AND u.is_active = true
  LIMIT 1;

  PERFORM set_config('app.password_reset_user_id', '', true);
END;
$$;

ALTER FUNCTION public.auth_validate_password_reset(TEXT)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_validate_password_reset(TEXT)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_validate_password_reset(TEXT)
  TO auth_app_user;

-- ---------------------------------------------------------------------------
-- 7. Narrow revocation of a specific unconsumed password reset record
--    Used to immediately revoke an undelivered token if delivery fails.
--    Never accepts a raw token; enforces FORCE RLS via app.password_reset_user_id.
-- ---------------------------------------------------------------------------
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

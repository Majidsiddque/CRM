-- Migration 010: Single-use 24-hour user invitation links (Login Part 3.1)
--
-- Security architecture:
--   - `public.auth_invitations` stores ONLY 64-character lowercase hex SHA-256
--     digests of 256-bit cryptographically random invitation tokens (never raw tokens).
--   - `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` are enforced with
--     the standard `inst_isolation` policy (`app.institute_id`).
--   - Direct table access is revoked from PUBLIC, `app_user`, and `auth_app_user`;
--     only `auth_executor` receives SELECT, INSERT, UPDATE (no DELETE / TRUNCATE).
--   - `public.auth_create_invitation` is owned by `auth_executor`, `SECURITY DEFINER`,
--     pinned to `SET search_path = pg_catalog, pg_temp`, verifies an active ADMIN
--     actor session live inside PostgreSQL, derives `institute_id` strictly from
--     the verified actor membership, sets transaction-local `app.institute_id` to
--     satisfy FORCE RLS, and enforces a 24-hour maximum TTL in database time.
--   - A unique partial index prevents duplicate active invitations for the same
--     `(institute_id, email)` while expired unconsumed invitations are revoked
--     before creating a replacement.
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
-- 2. auth_invitations table (SHA-256 token hashes only, FORCE RLS enabled)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  institute_id UUID NOT NULL REFERENCES public.institutes(id),
  invited_by_user_id UUID NOT NULL REFERENCES public.users(id),
  email VARCHAR(255) NOT NULL,
  role VARCHAR(20) NOT NULL CHECK (role IN ('ADMIN', 'STAFF', 'VIEWER')),
  token_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_by_user_id UUID REFERENCES public.users(id),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT uq_auth_invitations_token_hash UNIQUE (token_hash),
  CONSTRAINT chk_auth_invitations_email_normalized CHECK (
    email = lower(btrim(email)) AND length(email) >= 3
  ),
  CONSTRAINT chk_auth_invitations_token_hash_hex CHECK (
    token_hash ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT chk_auth_invitations_max_lifetime CHECK (
    revoked_at IS NOT NULL
    OR consumed_at IS NOT NULL
    OR (
      expires_at > created_at
      AND expires_at <= created_at + INTERVAL '24 hours'
    )
  ),
  CONSTRAINT chk_auth_invitations_single_terminal CHECK (
    NOT (consumed_at IS NOT NULL AND revoked_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_auth_invitations_institute_id
  ON public.auth_invitations (institute_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_invitations_active_institute_email
  ON public.auth_invitations (institute_id, email)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_auth_invitations_expires_at
  ON public.auth_invitations (expires_at);

ALTER TABLE public.auth_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_invitations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS inst_isolation ON public.auth_invitations;
CREATE POLICY inst_isolation ON public.auth_invitations
  USING (institute_id = NULLIF(current_setting('app.institute_id', true), '')::uuid)
  WITH CHECK (institute_id = NULLIF(current_setting('app.institute_id', true), '')::uuid);

REVOKE ALL ON TABLE public.auth_invitations FROM PUBLIC, app_user, auth_app_user;
GRANT SELECT, INSERT, UPDATE ON TABLE public.auth_invitations TO auth_executor;

-- ---------------------------------------------------------------------------
-- 3. ADMIN-verified invitation creation (derives institute_id from actor)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_create_invitation(
  p_actor_session_id UUID,
  p_actor_user_id UUID,
  p_email TEXT,
  p_role TEXT,
  p_token_hash TEXT,
  p_ttl_seconds INTEGER DEFAULT 86400
)
RETURNS TABLE (
  id UUID,
  institute_id UUID,
  invited_by_user_id UUID,
  email VARCHAR(255),
  role VARCHAR(20),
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
  v_actor RECORD;
  v_email VARCHAR(255);
  v_role VARCHAR(20);
  v_expires_at TIMESTAMPTZ;
  v_inv RECORD;
BEGIN
  IF p_actor_session_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'Forbidden: active ADMIN session required to create invitations'
      USING ERRCODE = '42501';
  END IF;

  v_email := lower(btrim(COALESCE(p_email, '')));
  IF length(v_email) < 3 OR length(v_email) > 255 OR v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' THEN
    RAISE EXCEPTION 'Invalid invitation email format';
  END IF;

  v_role := upper(btrim(COALESCE(p_role, '')));
  IF v_role NOT IN ('ADMIN', 'STAFF', 'VIEWER') THEN
    RAISE EXCEPTION 'Invalid invitation role';
  END IF;

  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid invitation token hash format';
  END IF;

  IF p_ttl_seconds IS NULL OR p_ttl_seconds < 60 OR p_ttl_seconds > 86400 THEN
    RAISE EXCEPTION 'Invitation TTL must be between 60 and 86400 seconds';
  END IF;

  -- Verify active ADMIN actor session and derive target institute_id from DB
  SELECT s.institute_id, m.role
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

  IF NOT FOUND OR v_actor.role <> 'ADMIN' THEN
    RAISE EXCEPTION 'Forbidden: active ADMIN session required to create invitations'
      USING ERRCODE = '42501';
  END IF;

  -- Bind transaction-local RLS context strictly to the verified actor institute
  PERFORM set_config('app.institute_id', v_actor.institute_id::TEXT, true);

  -- Reject inviting a user who is already an active member of this institute
  IF EXISTS (
    SELECT 1
      FROM public.users u
      JOIN public.institute_memberships m
        ON m.user_id = u.id
     WHERE u.email = v_email
       AND m.institute_id = v_actor.institute_id
       AND m.is_active = true
  ) THEN
    RAISE EXCEPTION 'User is already an active member of this institute'
      USING ERRCODE = '23505';
  END IF;

  -- Revoke any already-expired pending invitations for (institute_id, email)
  -- so an admin can re-invite after 24-hour expiry without tripping the unique active index.
  UPDATE public.auth_invitations
     SET revoked_at = v_now
   WHERE auth_invitations.institute_id = v_actor.institute_id
     AND auth_invitations.email = v_email
     AND auth_invitations.consumed_at IS NULL
     AND auth_invitations.revoked_at IS NULL
     AND auth_invitations.expires_at <= v_now;

  v_expires_at := v_now + make_interval(secs => p_ttl_seconds);

  INSERT INTO public.auth_invitations (
    institute_id,
    invited_by_user_id,
    email,
    role,
    token_hash,
    created_at,
    expires_at
  ) VALUES (
    v_actor.institute_id,
    p_actor_user_id,
    v_email,
    v_role,
    p_token_hash,
    v_now,
    v_expires_at
  )
  RETURNING
    auth_invitations.id,
    auth_invitations.institute_id,
    auth_invitations.invited_by_user_id,
    auth_invitations.email,
    auth_invitations.role,
    auth_invitations.created_at,
    auth_invitations.expires_at
  INTO v_inv;

  RETURN QUERY SELECT
    v_inv.id,
    v_inv.institute_id,
    v_inv.invited_by_user_id,
    v_inv.email,
    v_inv.role,
    v_inv.created_at,
    v_inv.expires_at;
END;
$$;

ALTER FUNCTION public.auth_create_invitation(UUID, UUID, TEXT, TEXT, TEXT, INTEGER)
  OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_create_invitation(UUID, UUID, TEXT, TEXT, TEXT, INTEGER)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_create_invitation(UUID, UUID, TEXT, TEXT, TEXT, INTEGER)
  TO auth_app_user;

-- Migration 009: PostgreSQL-backed progressive failed-login lockout & renewable slot leases
--
-- Security architecture:
--   - `public.auth_login_lockouts` and `public.auth_login_slots` store ONLY
--     64-character lowercase hex HMAC-SHA256 digests (never plaintext emails or raw IPs).
--   - Direct table access is revoked from PUBLIC, `app_user`, and `auth_app_user`;
--     only `auth_executor` receives SELECT, INSERT, UPDATE, DELETE.
--   - All functions are owned by `auth_executor`, `SECURITY DEFINER`, and pinned to
--     `SET search_path = pg_catalog, pg_temp`.
--   - Internal helper `auth_lock_scope_keys` is inaccessible to PUBLIC, `app_user`,
--     and `auth_app_user` (callable only by `auth_executor`-owned functions).
--   - Runtime functions are granted EXECUTE exclusively to `auth_app_user`
--     (`app_user` has zero EXECUTE privileges on `auth_*` functions).
--   - During dual-key HMAC rotation, `auth_record_login_failure` atomically mirrors
--     identical logical failure counts and lockout state across both active key
--     versions in one transaction, and reads use MAX (never SUM) to prevent
--     counter splitting or double-counting.
--   - `auth_prune_stale_login_lockouts` uses non-blocking singleton advisory lock
--     804213 (distinct from 804211 storage quota and 804212 migrations).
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
-- 2. Progressive lockout state & renewable in-flight slot lease tables
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_login_lockouts (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('ip_email', 'email')),
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  scope_key TEXT NOT NULL CHECK (scope_key ~ '^[0-9a-f]{64}$'),
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  first_failed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_failed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_type, key_version, scope_key),
  CONSTRAINT chk_auth_login_lockouts_max_duration CHECK (
    locked_until IS NULL
    OR locked_until <= updated_at + INTERVAL '30 minutes'
  ),
  CONSTRAINT chk_auth_login_lockouts_no_global_email_lock CHECK (
    scope_type <> 'email' OR locked_until IS NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_auth_login_lockouts_locked_until
  ON public.auth_login_lockouts (locked_until)
  WHERE locked_until IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_auth_login_lockouts_last_failed_at
  ON public.auth_login_lockouts (last_failed_at);

CREATE TABLE IF NOT EXISTS public.auth_login_slots (
  slot_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_version SMALLINT NOT NULL CHECK (key_version >= 1),
  ip_email_key TEXT NOT NULL CHECK (ip_email_key ~ '^[0-9a-f]{64}$'),
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  renewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT chk_auth_login_slots_heartbeat_window CHECK (
    expires_at > renewed_at
    AND expires_at <= renewed_at + INTERVAL '15 seconds'
  ),
  CONSTRAINT chk_auth_login_slots_max_lifetime CHECK (
    renewed_at >= acquired_at
    AND expires_at <= acquired_at + INTERVAL '60 seconds'
  )
);

CREATE INDEX IF NOT EXISTS idx_auth_login_slots_key_expires
  ON public.auth_login_slots (key_version, ip_email_key, expires_at);

CREATE INDEX IF NOT EXISTS idx_auth_login_slots_expires_at
  ON public.auth_login_slots (expires_at);

REVOKE ALL ON TABLE public.auth_login_lockouts FROM PUBLIC, app_user, auth_app_user;
REVOKE ALL ON TABLE public.auth_login_slots FROM PUBLIC, app_user, auth_app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_login_lockouts TO auth_executor;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_login_slots TO auth_executor;

-- ---------------------------------------------------------------------------
-- 3. Internal helper: input validation + canonical ascending advisory locks
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_lock_scope_keys(
  p_scope_type TEXT,
  p_key_version SMALLINT,
  p_scope_key TEXT,
  p_secondary_key_version SMALLINT DEFAULT NULL,
  p_secondary_scope_key TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_k1 BIGINT;
  v_k2 BIGINT;
BEGIN
  IF p_scope_type IS NULL OR p_scope_type NOT IN ('ip_email', 'email') THEN
    RAISE EXCEPTION 'Invalid lockout scope type';
  END IF;
  IF p_key_version IS NULL OR p_key_version < 1 THEN
    RAISE EXCEPTION 'Invalid lockout key version';
  END IF;
  IF p_scope_key IS NULL OR p_scope_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid % lockout key format', p_scope_type;
  END IF;
  IF (p_secondary_key_version IS NULL) <> (p_secondary_scope_key IS NULL) THEN
    RAISE EXCEPTION 'Secondary lockout key version and key must both be provided or both NULL';
  END IF;
  IF p_secondary_key_version IS NOT NULL THEN
    IF p_secondary_key_version < 1 THEN
      RAISE EXCEPTION 'Invalid secondary lockout key version';
    END IF;
    IF p_secondary_key_version = p_key_version THEN
      RAISE EXCEPTION 'Secondary lockout key version must differ from primary key version';
    END IF;
    IF p_secondary_scope_key !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'Invalid secondary % lockout key format', p_scope_type;
    END IF;
  END IF;

  v_k1 := hashtextextended(p_scope_type || ':' || p_scope_key, p_key_version::BIGINT);
  IF p_secondary_key_version IS NULL THEN
    PERFORM pg_advisory_xact_lock(v_k1);
  ELSE
    v_k2 := hashtextextended(p_scope_type || ':' || p_secondary_scope_key, p_secondary_key_version::BIGINT);
    IF v_k1 = v_k2 THEN
      PERFORM pg_advisory_xact_lock(v_k1);
    ELSIF v_k1 < v_k2 THEN
      PERFORM pg_advisory_xact_lock(v_k1);
      PERFORM pg_advisory_xact_lock(v_k2);
    ELSE
      PERFORM pg_advisory_xact_lock(v_k2);
      PERFORM pg_advisory_xact_lock(v_k1);
    END IF;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Atomic admission check + unique slot_id renewable lease acquisition
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_acquire_login_slot(
  p_key_version SMALLINT,
  p_ip_email_key TEXT,
  p_email_key TEXT,
  p_secondary_key_version SMALLINT DEFAULT NULL,
  p_secondary_ip_email_key TEXT DEFAULT NULL,
  p_secondary_email_key TEXT DEFAULT NULL,
  p_max_in_flight INTEGER DEFAULT 2,
  p_lease_seconds INTEGER DEFAULT 10
)
RETURNS TABLE (
  allowed BOOLEAN,
  retry_after_seconds INTEGER,
  slot_id UUID,
  distributed_risk BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_decay_cutoff TIMESTAMPTZ := v_now - INTERVAL '1 hour';
  v_max_until TIMESTAMPTZ;
  v_email_failures INTEGER := 0;
  v_distributed_risk BOOLEAN := false;
  v_active_slots INTEGER := 0;
  v_slot_id UUID;
  v_clamped_lease INTEGER := GREATEST(1, LEAST(COALESCE(p_lease_seconds, 10), 15));
BEGIN
  IF p_email_key IS NULL OR p_email_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid email lockout key format';
  END IF;
  IF (p_secondary_key_version IS NULL) <> (p_secondary_ip_email_key IS NULL)
     OR (p_secondary_key_version IS NULL) <> (p_secondary_email_key IS NULL) THEN
    RAISE EXCEPTION 'Secondary lockout key version, ip_email key, and email key must all be provided or all NULL';
  END IF;
  IF p_secondary_email_key IS NOT NULL AND p_secondary_email_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid secondary email lockout key format';
  END IF;

  -- Consistent sorted advisory lock across primary + optional secondary key version
  PERFORM public.auth_lock_scope_keys(
    'ip_email', p_key_version, p_ip_email_key, p_secondary_key_version, p_secondary_ip_email_key
  );

  -- Non-blocking distributed risk signal across primary + optional secondary key version.
  -- Uses MAX (never SUM) because dual-key failure recording mirrors identical logical counts.
  SELECT COALESCE(MAX(CASE WHEN last_failed_at >= v_decay_cutoff THEN failed_attempts ELSE 0 END), 0)
    INTO v_email_failures
    FROM public.auth_login_lockouts
   WHERE scope_type = 'email'
     AND (
       (key_version = p_key_version AND scope_key = p_email_key)
       OR (p_secondary_key_version IS NOT NULL AND p_secondary_email_key IS NOT NULL
           AND key_version = p_secondary_key_version AND scope_key = p_secondary_email_key)
     );
  v_distributed_risk := v_email_failures >= 10;

  -- Check active hard lockout on ip_email across primary + optional secondary key version
  SELECT MAX(locked_until)
    INTO v_max_until
    FROM public.auth_login_lockouts
   WHERE scope_type = 'ip_email'
     AND (
       (key_version = p_key_version AND scope_key = p_ip_email_key)
       OR (p_secondary_key_version IS NOT NULL AND p_secondary_ip_email_key IS NOT NULL
           AND key_version = p_secondary_key_version AND scope_key = p_secondary_ip_email_key)
     );

  IF v_max_until IS NOT NULL AND v_max_until > v_now THEN
    RETURN QUERY SELECT
      false,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_max_until - v_now)))::INTEGER),
      NULL::UUID,
      v_distributed_risk;
    RETURN;
  END IF;

  -- Purge expired leases across primary + optional secondary key version
  DELETE FROM public.auth_login_slots
   WHERE expires_at <= v_now
     AND (
       (key_version = p_key_version AND ip_email_key = p_ip_email_key)
       OR (p_secondary_key_version IS NOT NULL AND p_secondary_ip_email_key IS NOT NULL
           AND key_version = p_secondary_key_version AND ip_email_key = p_secondary_ip_email_key)
     );

  -- Count active leases across BOTH primary + optional secondary key version (shared limit)
  SELECT COUNT(*)::INTEGER
    INTO v_active_slots
    FROM public.auth_login_slots
   WHERE expires_at > v_now
     AND (
       (key_version = p_key_version AND ip_email_key = p_ip_email_key)
       OR (p_secondary_key_version IS NOT NULL AND p_secondary_ip_email_key IS NOT NULL
           AND key_version = p_secondary_key_version AND ip_email_key = p_secondary_ip_email_key)
     );

  IF v_active_slots >= GREATEST(1, COALESCE(p_max_in_flight, 2)) THEN
    RETURN QUERY SELECT false, 2, NULL::UUID, v_distributed_risk;
    RETURN;
  END IF;

  INSERT INTO public.auth_login_slots (key_version, ip_email_key, acquired_at, renewed_at, expires_at)
  VALUES (p_key_version, p_ip_email_key, v_now, v_now, v_now + make_interval(secs => v_clamped_lease))
  RETURNING auth_login_slots.slot_id INTO v_slot_id;

  RETURN QUERY SELECT true, 0, v_slot_id, v_distributed_risk;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Bounded lease renewal heartbeat (<= 15s per renewal, <= 60s total lifetime)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_renew_login_slot(
  p_slot_id UUID,
  p_lease_seconds INTEGER DEFAULT 10
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_clamped_lease INTEGER := GREATEST(1, LEAST(COALESCE(p_lease_seconds, 10), 15));
  v_updated INTEGER := 0;
BEGIN
  IF p_slot_id IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.auth_login_slots
     SET renewed_at = v_now,
         expires_at = LEAST(
           v_now + make_interval(secs => v_clamped_lease),
           acquired_at + INTERVAL '60 seconds'
         )
   WHERE slot_id = p_slot_id
     AND expires_at > v_now
     AND acquired_at + INTERVAL '60 seconds' > v_now;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Serialized atomic failure recording (mirrored across primary + secondary)
--    + token-specific idempotent slot release
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_record_login_failure(
  p_slot_id UUID,
  p_key_version SMALLINT,
  p_ip_email_key TEXT,
  p_email_key TEXT,
  p_secondary_key_version SMALLINT DEFAULT NULL,
  p_secondary_ip_email_key TEXT DEFAULT NULL,
  p_secondary_email_key TEXT DEFAULT NULL
)
RETURNS TABLE (
  is_locked BOOLEAN,
  retry_after_seconds INTEGER,
  distributed_risk BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_decay_cutoff TIMESTAMPTZ := v_now - INTERVAL '1 hour';
  v_existing_ip_count INTEGER := 0;
  v_existing_ip_first TIMESTAMPTZ;
  v_ip_count INTEGER;
  v_ip_first TIMESTAMPTZ;
  v_ip_wait INTEGER := 0;
  v_ip_locked_until TIMESTAMPTZ;
  v_existing_email_count INTEGER := 0;
  v_existing_email_first TIMESTAMPTZ;
  v_email_count INTEGER;
  v_email_first TIMESTAMPTZ;
BEGIN
  IF p_key_version IS NULL OR p_key_version < 1 THEN
    RAISE EXCEPTION 'Invalid lockout key version';
  END IF;
  IF p_ip_email_key IS NULL OR p_ip_email_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid ip_email lockout key format';
  END IF;
  IF p_email_key IS NULL OR p_email_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid email lockout key format';
  END IF;
  IF (p_secondary_key_version IS NULL) <> (p_secondary_ip_email_key IS NULL)
     OR (p_secondary_key_version IS NULL) <> (p_secondary_email_key IS NULL) THEN
    RAISE EXCEPTION 'Secondary lockout key version, ip_email key, and email key must all be provided or all NULL';
  END IF;
  IF p_secondary_key_version IS NOT NULL THEN
    IF p_secondary_key_version < 1 THEN
      RAISE EXCEPTION 'Invalid secondary lockout key version';
    END IF;
    IF p_secondary_key_version = p_key_version THEN
      RAISE EXCEPTION 'Secondary lockout key version must differ from primary key version';
    END IF;
    IF p_secondary_ip_email_key !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'Invalid secondary ip_email lockout key format';
    END IF;
    IF p_secondary_email_key !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'Invalid secondary email lockout key format';
    END IF;
  END IF;

  -- Strict lock hierarchy: ip_email locks first (sorted), then email locks (sorted)
  PERFORM public.auth_lock_scope_keys(
    'ip_email', p_key_version, p_ip_email_key, p_secondary_key_version, p_secondary_ip_email_key
  );
  PERFORM public.auth_lock_scope_keys(
    'email', p_key_version, p_email_key, p_secondary_key_version, p_secondary_email_key
  );

  -- Idempotent token-specific slot release
  IF p_slot_id IS NOT NULL THEN
    DELETE FROM public.auth_login_slots WHERE slot_id = p_slot_id;
  END IF;

  -- Read unified logical ip_email failure count across primary + optional secondary version (MAX, never SUM)
  SELECT COALESCE(MAX(CASE WHEN last_failed_at >= v_decay_cutoff THEN failed_attempts ELSE 0 END), 0),
         MIN(CASE WHEN last_failed_at >= v_decay_cutoff THEN first_failed_at END)
    INTO v_existing_ip_count, v_existing_ip_first
    FROM public.auth_login_lockouts
   WHERE scope_type = 'ip_email'
     AND (
       (key_version = p_key_version AND scope_key = p_ip_email_key)
       OR (p_secondary_key_version IS NOT NULL
           AND key_version = p_secondary_key_version AND scope_key = p_secondary_ip_email_key)
     );

  v_ip_count := LEAST(v_existing_ip_count + 1, 1000);
  v_ip_first := COALESCE(v_existing_ip_first, v_now);
  v_ip_wait := CASE
    WHEN v_ip_count < 5 THEN 0
    WHEN v_ip_count = 5 THEN 30
    WHEN v_ip_count = 6 THEN 60
    WHEN v_ip_count = 7 THEN 300
    WHEN v_ip_count = 8 THEN 900
    ELSE 1800
  END;
  v_ip_locked_until := CASE
    WHEN v_ip_wait > 0 THEN v_now + make_interval(secs => v_ip_wait)
    ELSE NULL
  END;

  -- Atomically mirror identical logical ip_email state to primary (+ secondary during dual-key rotation)
  INSERT INTO public.auth_login_lockouts (
    scope_type, key_version, scope_key, failed_attempts,
    first_failed_at, last_failed_at, locked_until, updated_at
  )
  SELECT 'ip_email', kv.key_version, kv.scope_key, v_ip_count,
         v_ip_first, v_now, v_ip_locked_until, v_now
    FROM (
      VALUES
        (p_key_version, p_ip_email_key),
        (p_secondary_key_version, p_secondary_ip_email_key)
    ) AS kv(key_version, scope_key)
   WHERE kv.key_version IS NOT NULL
     AND kv.scope_key IS NOT NULL
   ORDER BY kv.key_version ASC, kv.scope_key ASC
  ON CONFLICT (scope_type, key_version, scope_key) DO UPDATE SET
    failed_attempts = EXCLUDED.failed_attempts,
    first_failed_at = EXCLUDED.first_failed_at,
    last_failed_at = EXCLUDED.last_failed_at,
    locked_until = EXCLUDED.locked_until,
    updated_at = EXCLUDED.updated_at;

  -- Read unified logical email distributed-risk count across primary + optional secondary version (MAX, never SUM)
  SELECT COALESCE(MAX(CASE WHEN last_failed_at >= v_decay_cutoff THEN failed_attempts ELSE 0 END), 0),
         MIN(CASE WHEN last_failed_at >= v_decay_cutoff THEN first_failed_at END)
    INTO v_existing_email_count, v_existing_email_first
    FROM public.auth_login_lockouts
   WHERE scope_type = 'email'
     AND (
       (key_version = p_key_version AND scope_key = p_email_key)
       OR (p_secondary_key_version IS NOT NULL
           AND key_version = p_secondary_key_version AND scope_key = p_secondary_email_key)
     );

  v_email_count := LEAST(v_existing_email_count + 1, 1000);
  v_email_first := COALESCE(v_existing_email_first, v_now);

  -- Atomically mirror identical logical email risk state (locked_until ALWAYS NULL)
  INSERT INTO public.auth_login_lockouts (
    scope_type, key_version, scope_key, failed_attempts,
    first_failed_at, last_failed_at, locked_until, updated_at
  )
  SELECT 'email', kv.key_version, kv.scope_key, v_email_count,
         v_email_first, v_now, NULL::TIMESTAMPTZ, v_now
    FROM (
      VALUES
        (p_key_version, p_email_key),
        (p_secondary_key_version, p_secondary_email_key)
    ) AS kv(key_version, scope_key)
   WHERE kv.key_version IS NOT NULL
     AND kv.scope_key IS NOT NULL
   ORDER BY kv.key_version ASC, kv.scope_key ASC
  ON CONFLICT (scope_type, key_version, scope_key) DO UPDATE SET
    failed_attempts = EXCLUDED.failed_attempts,
    first_failed_at = EXCLUDED.first_failed_at,
    last_failed_at = EXCLUDED.last_failed_at,
    locked_until = NULL,
    updated_at = EXCLUDED.updated_at;

  RETURN QUERY SELECT (v_ip_wait > 0), v_ip_wait, (v_email_count >= 10);
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Serialized clear of ONLY ip_email lockout row(s) + token-specific release
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_clear_login_lockout(
  p_slot_id UUID,
  p_key_version SMALLINT,
  p_ip_email_key TEXT,
  p_secondary_key_version SMALLINT DEFAULT NULL,
  p_secondary_ip_email_key TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Serialize with concurrent auth_acquire_login_slot() and auth_record_login_failure()
  PERFORM public.auth_lock_scope_keys(
    'ip_email', p_key_version, p_ip_email_key, p_secondary_key_version, p_secondary_ip_email_key
  );

  IF p_slot_id IS NOT NULL THEN
    DELETE FROM public.auth_login_slots WHERE slot_id = p_slot_id;
  END IF;

  DELETE FROM public.auth_login_lockouts
   WHERE scope_type = 'ip_email'
     AND (
       (key_version = p_key_version AND scope_key = p_ip_email_key)
       OR (p_secondary_key_version IS NOT NULL AND p_secondary_ip_email_key IS NOT NULL
           AND key_version = p_secondary_key_version AND scope_key = p_secondary_ip_email_key)
     );
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Idempotent token-specific slot release for finally / error paths
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_release_login_slot(
  p_slot_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_slot_id IS NOT NULL THEN
    DELETE FROM public.auth_login_slots WHERE slot_id = p_slot_id;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Singleton-locked bounded stale-row cleanup (advisory lock 804213)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_prune_stale_login_lockouts(
  p_older_than INTERVAL DEFAULT INTERVAL '24 hours',
  p_batch_size INTEGER DEFAULT 1000
)
RETURNS TABLE (
  deleted_lockouts INTEGER,
  deleted_slots INTEGER,
  skipped BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_cutoff TIMESTAMPTZ := v_now - GREATEST(COALESCE(p_older_than, INTERVAL '24 hours'), INTERVAL '2 hours');
  v_batch INTEGER := GREATEST(1, LEAST(COALESCE(p_batch_size, 1000), 10000));
  v_lockouts_deleted INTEGER := 0;
  v_slots_deleted INTEGER := 0;
BEGIN
  -- Non-blocking singleton lock so only one ECS instance prunes at a time
  IF NOT pg_try_advisory_xact_lock(804213) THEN
    RETURN QUERY SELECT 0, 0, true;
    RETURN;
  END IF;

  WITH doomed_lockouts AS (
    SELECT ctid
      FROM public.auth_login_lockouts
     WHERE last_failed_at < v_cutoff
       AND (locked_until IS NULL OR locked_until < v_now)
     ORDER BY last_failed_at ASC
     LIMIT v_batch
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.auth_login_lockouts t
   USING doomed_lockouts d
   WHERE t.ctid = d.ctid
     AND t.last_failed_at < v_cutoff
     AND (t.locked_until IS NULL OR t.locked_until < v_now);
  GET DIAGNOSTICS v_lockouts_deleted = ROW_COUNT;

  WITH doomed_slots AS (
    SELECT slot_id
      FROM public.auth_login_slots
     WHERE expires_at <= v_now
     ORDER BY expires_at ASC
     LIMIT v_batch
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.auth_login_slots s
   USING doomed_slots d
   WHERE s.slot_id = d.slot_id
     AND s.expires_at <= v_now;
  GET DIAGNOSTICS v_slots_deleted = ROW_COUNT;

  RETURN QUERY SELECT v_lockouts_deleted, v_slots_deleted, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. Ownership and least-privilege grants
-- ---------------------------------------------------------------------------
ALTER FUNCTION public.auth_lock_scope_keys(TEXT, SMALLINT, TEXT, SMALLINT, TEXT) OWNER TO auth_executor;
ALTER FUNCTION public.auth_acquire_login_slot(SMALLINT, TEXT, TEXT, SMALLINT, TEXT, TEXT, INTEGER, INTEGER) OWNER TO auth_executor;
ALTER FUNCTION public.auth_renew_login_slot(UUID, INTEGER) OWNER TO auth_executor;
ALTER FUNCTION public.auth_record_login_failure(UUID, SMALLINT, TEXT, TEXT, SMALLINT, TEXT, TEXT) OWNER TO auth_executor;
ALTER FUNCTION public.auth_clear_login_lockout(UUID, SMALLINT, TEXT, SMALLINT, TEXT) OWNER TO auth_executor;
ALTER FUNCTION public.auth_release_login_slot(UUID) OWNER TO auth_executor;
ALTER FUNCTION public.auth_prune_stale_login_lockouts(INTERVAL, INTEGER) OWNER TO auth_executor;

REVOKE ALL ON FUNCTION public.auth_lock_scope_keys(TEXT, SMALLINT, TEXT, SMALLINT, TEXT) FROM PUBLIC, app_user, auth_app_user;
REVOKE ALL ON FUNCTION public.auth_acquire_login_slot(SMALLINT, TEXT, TEXT, SMALLINT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, app_user;
REVOKE ALL ON FUNCTION public.auth_renew_login_slot(UUID, INTEGER) FROM PUBLIC, app_user;
REVOKE ALL ON FUNCTION public.auth_record_login_failure(UUID, SMALLINT, TEXT, TEXT, SMALLINT, TEXT, TEXT) FROM PUBLIC, app_user;
REVOKE ALL ON FUNCTION public.auth_clear_login_lockout(UUID, SMALLINT, TEXT, SMALLINT, TEXT) FROM PUBLIC, app_user;
REVOKE ALL ON FUNCTION public.auth_release_login_slot(UUID) FROM PUBLIC, app_user;
REVOKE ALL ON FUNCTION public.auth_prune_stale_login_lockouts(INTERVAL, INTEGER) FROM PUBLIC, app_user;

GRANT EXECUTE ON FUNCTION public.auth_acquire_login_slot(SMALLINT, TEXT, TEXT, SMALLINT, TEXT, TEXT, INTEGER, INTEGER) TO auth_app_user;
GRANT EXECUTE ON FUNCTION public.auth_renew_login_slot(UUID, INTEGER) TO auth_app_user;
GRANT EXECUTE ON FUNCTION public.auth_record_login_failure(UUID, SMALLINT, TEXT, TEXT, SMALLINT, TEXT, TEXT) TO auth_app_user;
GRANT EXECUTE ON FUNCTION public.auth_clear_login_lockout(UUID, SMALLINT, TEXT, SMALLINT, TEXT) TO auth_app_user;
GRANT EXECUTE ON FUNCTION public.auth_release_login_slot(UUID) TO auth_app_user;
GRANT EXECUTE ON FUNCTION public.auth_prune_stale_login_lockouts(INTERVAL, INTEGER) TO auth_app_user;

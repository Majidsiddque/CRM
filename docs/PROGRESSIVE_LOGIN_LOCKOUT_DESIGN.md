# Progressive Login Lockout — Implementation Design (For Review)

> **Status:** Finalized concurrency-hardened design & SQL/API specification prepared for review **before** implementation. Existing `src/auth/rateLimit.ts`, `src/auth/routes.ts`, `src/auth/authRepository.ts`, and migrations `001`–`008` are untouched. None of the proposed SQL or API changes below are implemented yet.

---

## 1. Current State & Gaps

- `src/auth/rateLimit.ts` implements an in-memory sliding-window limiter (`createRateLimiter`) wired in `src/auth/routes.ts` as:
  - `ipSprayLimiter`: 100 attempts / 15 min per IP (`ip:<ip>`)
  - `loginLimiter`: 20 attempts / 15 min per `(ip, normalizedEmail)` (`<ip>:<email>`)
  - `challengeLimiter`: 30 attempts / 15 min per IP (`challenge:<ip>`)
- **Limitations of in-memory-only limiting:**
  1. State is per-process — horizontal scaling across multiple ECS/Fargate tasks multiplies effective brute-force allowance by task count, and container restarts wipe counters.
  2. Window is fixed (no progressive backoff escalation after consecutive incorrect passwords).
  3. Does not distinguish successful logins from failed password attempts.

---

## 2. Two-Tier Defense-in-Depth Architecture

**Keep `src/auth/rateLimit.ts` intact as L1 (fast in-memory burst protection)** so volumetric floods are rejected before touching PostgreSQL or Argon2id.

**Add L2 (PostgreSQL-backed progressive failed-login lockout)** owned by `auth_executor` and accessed exclusively via `SECURITY DEFINER` functions by `auth_app_user`:

### A. Scope Separation & Distributed-Risk Policy
1. **Primary hard-blocking scope (`scope_type = 'ip_email'`):**
   - Keyed by `HMAC-SHA256(AUTH_LOCKOUT_HMAC_KEY, 'ip_email:' || ip_bucket || ':' || normalized_email)`.
   - **Sole hard-blocking (`HTTP 429`) lockout mechanism.** Isolates brute-force attempts from a specific normalized IP subnet (`/24` IPv4 or `/48` IPv6) against a specific email without blocking legitimate users authenticating from another network.
2. **Secondary distributed-risk scope (`scope_type = 'email'`):**
   - Keyed by `HMAC-SHA256(AUTH_LOCKOUT_HMAC_KEY, 'email:' || normalized_email)`.
   - **Cross-IP account-wide hard lockout is explicitly prohibited.** The global `email` counter must **never** hard-block (`429`) legitimate users authenticating from a clean IP (`locked_until` is always `NULL` on `scope_type = 'email'`, enforced by a DB `CHECK` constraint).
   - **Safe initial behavior:** When distributed failures across IPs reach `>= 10` within the 1-hour decay window, `auth_acquire_login_slot()` / `auth_record_login_failure()` return `distributed_risk = true`, and the backend emits a **structured security-event log** (`event: "auth.login.distributed_risk"`, `emailKeyPrefix` [first 8 hex chars of HMAC — never plaintext email or full HMAC], `ipBucket`, `keyVersion`).
   - **Further step-up behavior (e.g., MFA/CAPTCHA step-up or lowered per-IP thresholds) requires separate product and security approval** before implementation.

### B. Keyed HMAC-SHA256 Identifiers & Two-Phase Zero-Downtime Key Rotation
- Plaintext emails and raw IPs are **never** stored in `public.auth_login_lockouts` or `public.auth_login_slots`.
- Keys are computed using **HMAC-SHA256** with a dedicated, stable server-side secret `AUTH_LOCKOUT_HMAC_KEY` (`>= 32` random bytes, stored in AWS Secrets Manager in staging/prod; **separate** from `AUTH_JWT_SECRET` so JWT signing key rotation does not wipe lockout state).
- **Environment variables for rotation:**
  - `AUTH_LOCKOUT_HMAC_KEY` + `AUTH_LOCKOUT_HMAC_KEY_VERSION` (active primary key, positive integer `N`) — startup **fails closed** in production if missing or `< 32` bytes.
  - Optional `AUTH_LOCKOUT_HMAC_KEY_SECONDARY` + `AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION` (co-read/co-lock/mirrored-write secondary key during rotation, positive integer `M != N`).
- **Two-Phase Rolling ECS Deployment Protocol (eliminates mixed-version slot doubling AND counter splitting):**
  - If old ECS tasks knew only `K1` while new tasks wrote only under `K2`, old tasks would lock/count only `(1, hmac_v1)` while new tasks locked/counted `(2, hmac_v2)` — allowing up to `2 * p_max_in_flight` concurrent slots AND splitting consecutive failures across `v1` and `v2` so neither counter reaches the 5-failure lockout threshold.
  - **Mirrored dual-key failure writes & `MAX` reads:** Whenever `SECONDARY` is configured (both Phase 1 and Phase 2), `auth_record_login_failure()` reads the logical current count across **both** active versions using `MAX(failed_attempts)` (never `SUM`, which would double-count mirrored rows), computes the single next count (`v_next_count = LEAST(v_existing + 1, 1000)`) and `locked_until`, and atomically upserts **identical** logical counts and `locked_until` into **both** the primary and secondary rows in one PostgreSQL transaction (for both `ip_email` and `email` scopes). `auth_acquire_login_slot()` likewise reads `MAX(locked_until)` for `ip_email` and `MAX(failed_attempts)` for `email` across both versions.
  - **Phase 1 (Introduce `K2` as mirrored secondary):** Set `PRIMARY = K1 (v1)`, `SECONDARY = K2 (v2)` and roll all ECS tasks to completion. Every running task acquires the **exact same sorted lock pair** `{lock(v1), lock(v2)}`, shares slot counts across both versions, and mirrors every failure update identically to both `v1` and `v2` (propagating any pre-Phase-1 `v1` count into `v2` on the next failure).
  - **Phase 2 (Promote `K2` to primary):** Swap to `PRIMARY = K2 (v2)`, `SECONDARY = K1 (v1)` and roll all ECS tasks. Because both old (Phase 1) and new (Phase 2) tasks lock the identical sorted lock pairs, count active slots across **both** `v1` and `v2`, and mirror identical failure counts to **both** `v1` and `v2`, overlapping ECS instances share one strict admission limit and one unified escalation counter (alternating failures across Phase 1 and Phase 2 instances trigger the 30s lockout on the exact 5th total failure) with zero doubling, zero counter splitting, and zero deadlocks.
  - **Phase 3 (Retire `K1` after retention window):** Confirm all ECS tasks are running Phase 2, then keep `SECONDARY = K1 (v1)` until **all** pre-Phase-1 `key_version = 1`-only records are irrelevant — past both `locked_until <= now()` AND `last_failed_at < now() - INTERVAL '1 hour'` (minimum safe retention **`>= 2 hours`** = 1h decay + 30m max lockout + 30m operational buffer, or verified via zero active `key_version = 1`-only rows). Because every Phase 1/2 failure already mirrored its state into `v2`, removing `SECONDARY` variables and rolling ECS is lossless.
- **Symmetric Rollback:** At any point during Phase 2 (before Phase 3 retirement), swap `PRIMARY` back to `K1 (v1)` and `SECONDARY` to `K2 (v2)`. Because Phase 2 mirrored every failure count and `locked_until` into `v1` as well as `v2`, and all functions lock in sorted order, rollback preserves active lockouts, exact failure counts, and shared slot limits symmetrically.

### C. Validated IP Parsing, IPv4-Mapped IPv6 Normalization & Proxy Trust
- `normalizeIpBucket(rawIp: string): string` must use Node's `isIP()` (`node:net`):
  1. Trim whitespace and strip any IPv4-mapped IPv6 prefix (`::ffff:a.b.c.d` → `a.b.c.d`, case-insensitive).
  2. If `isIP(cleaned) === 4`: mask to `/24` (`a.b.c.0/24`).
  3. If `isIP(cleaned) === 6`: normalize and mask to `/48` (`h1:h2:h3::/48`).
  4. Otherwise (missing/unparseable): return `'unknown'`.
- Stripping `::ffff:` before bucketing prevents all IPv4 traffic on dual-stack Node.js sockets from collapsing into a single `::ffff:0:0/48` bucket.
- **ALB-only `trust proxy` assumption:** Express configures `app.set('trust proxy', 1)` (`src/app.ts`), which assumes every client request arrives through the trusted AWS Application Load Balancer (ALB) so `req.ip` reflects the ALB-appended client IP. The backend security group (`aws_security_group.backend`) **must** restrict port `3000` ingress strictly to the ALB security group (`aws_security_group.alb`); direct public access to the backend must never be allowed, or untrusted `X-Forwarded-For` headers could spoof `req.ip`.

### D. Consistent Transaction Serialization & Deadlock-Free Lock Ordering
- **Single serialization protocol across ALL state-changing/admission functions:**
  - `auth_acquire_login_slot()`, `auth_record_login_failure()`, and `auth_clear_login_lockout()` **all** acquire the exact same transaction-scoped `ip_email` advisory lock(s) via internal helper `auth_lock_scope_keys('ip_email', p_key_version, p_ip_email_key, p_secondary_key_version, p_secondary_ip_email_key)` as their **first** DB operation (immediately after input validation).
  - `auth_record_login_failure()` additionally acquires transaction-scoped `email` advisory lock(s) via `auth_lock_scope_keys('email', p_key_version, p_email_key, p_secondary_key_version, p_secondary_email_key)` **after** the `ip_email` locks, serializing mirrored `email` counter updates across concurrent IP buckets targeting the same email.
  - Lock keys are computed as `k1 = hashtextextended(p_scope_type || ':' || p_scope_key, p_key_version::BIGINT)` and (when secondary is provided) `k2 = hashtextextended(p_scope_type || ':' || p_secondary_scope_key, p_secondary_key_version::BIGINT)`.
  - When both `k1` and `k2` are present, locks are acquired in **strict ascending numeric order** (`LEAST(k1, k2)` then `GREATEST(k1, k2)` if `k1 <> k2`), and mirrored row upserts execute in canonical ascending `(key_version, scope_key)` order. Because `ip_email` and `email` advisory lock domains are disjoint and no function ever acquires `email` before `ip_email`, the global lock hierarchy (`ip_email` ascending → `email` ascending → row locks) guarantees **zero deadlocks** even during concurrent Phase 1/Phase 2 rolling deployments and multi-IP sprays against the same email.
  - **Transaction boundaries:** Every `SECURITY DEFINER` function executes in a single short PostgreSQL transaction with zero external I/O or Argon2id work inside the transaction. Because `acquire`, `record_failure`, and `clear` all serialize on the same `ip_email` lock(s), a `record_failure` committing a hard `locked_until` is guaranteed to be visible to any queued `acquire` (preventing post-lockout admission races), and `clear` vs `record_failure` strictly linearize.
  - `auth_release_login_slot(p_slot_id)` and `auth_renew_login_slot(p_slot_id, ...)` operate solely on the unique `slot_id` primary key and do not acquire advisory locks (cannot deadlock with `auth_lock_scope_keys`).
  - `auth_prune_stale_login_lockouts()` acquires a non-blocking transaction-scoped singleton advisory lock (`pg_try_advisory_xact_lock(804213)`, distinct from `804211` for storage quota and `804212` for migrations) so concurrent ECS cleanup timers skip cleanly without contending or deadlocking.

### E. Renewable Token-Specific Slot Leases & Honest Concurrency Semantics
- Active in-flight login attempts are tracked in **`public.auth_login_slots`**, where each admitted request receives a unique **`slot_id UUID`**.
- **Bounded renewable lease rules:**
  - **Initial lease:** `10 seconds` (`p_lease_seconds` clamped to `1..15` seconds, enforced by `CHECK (expires_at > renewed_at AND expires_at <= renewed_at + INTERVAL '15 seconds')`).
  - **Heartbeat interval:** Application starts a `setInterval` every `4 seconds` (unref'd timer, cleared in `finally`) calling `auth_renew_login_slot(slotId, 10)` while Argon2id or DB work is still running.
  - **Absolute hard lifetime ceiling:** `CHECK (expires_at <= acquired_at + INTERVAL '60 seconds')` guarantees no runaway/zombie renewal loop can hold a slot past 60 seconds, while a crashed process's unrenewed slot expires automatically within `<= 10 seconds`.
  - **Token-specific idempotent release:** `auth_record_login_failure(p_slot_id, ...)`, `auth_clear_login_lockout(p_slot_id, ...)`, and `auth_release_login_slot(p_slot_id)` all execute `DELETE FROM public.auth_login_slots WHERE slot_id = p_slot_id`. Even if both failure/clear and `finally` execute, the second `DELETE` is a safe 0-row no-op and can never release another request's slot.
- **Honest concurrency bound caveat (no overclaiming):**
  - Node.js `argon2.verify()` executes in the libuv threadpool and **cannot be forcibly preempted mid-computation** if a lease expires or `auth_renew_login_slot()` fails (e.g., transient DB outage or severe CPU starvation).
  - Therefore, `public.auth_login_slots` enforces a **best-effort distributed admission bound** (`<= p_max_in_flight` admitted simultaneously under normal latency, backed by L1 `ipSprayLimiter` + `loginLimiter`), **not** an absolute OS-level CPU preemption ceiling.
  - **Expired/failed renewal handling:** If `auth_renew_login_slot()` returns `false` (lease expired or 60s cap reached) or errors, the application stops the heartbeat timer, marks `leaseLost = true`, and **refuses to issue an authenticated session or refresh cookie** if `leaseLost === true` (returning `503` / `429` cleanly) while `finally` still safely calls `auth_release_login_slot(slotId)` (idempotent 0-row no-op if already purged).

### F. Escalation Ladder (`ip_email` Hard Lockout, Database Time Only)

| Consecutive Failed Passwords (`ip_email`) | Wait Duration (`Retry-After`) |
| --- | --- |
| 1 – 4 | `0 s` (no lockout) |
| 5 | `30 s` |
| 6 | `60 s` (1 min) |
| 7 | `300 s` (5 min) |
| 8 | `900 s` (15 min) |
| >= 9 | `1800 s` (30 min cap) |

- Maximum lockout is capped at **30 minutes (`1800` seconds)** and enforced by a DB `CHECK` constraint (`locked_until <= updated_at + INTERVAL '30 minutes'`).
- Stale counters reset automatically after **1 hour** of inactivity (`last_failed_at < now() - INTERVAL '1 hour'`).

---

## 3. Proposed Migration (`db/migrations/009_auth_progressive_login_lockout.sql`)

```sql
-- Migration 009: PostgreSQL-backed progressive failed-login lockout & renewable slot leases
-- Owned by auth_executor; auth_app_user has EXECUTE only on SECURITY DEFINER functions.

-- Ensure migration principal can transfer ownership to auth_executor on Amazon RDS
DO $$
BEGIN
  EXECUTE format('GRANT auth_executor TO %I', current_user);
END
$$;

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

-- Dedicated per-request renewable lease table (unique slot_id ensures idempotent release)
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

-- Internal helper: validates inputs and acquires transaction-scoped advisory locks
-- in strict ascending 64-bit order across primary and optional secondary key versions.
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

-- 1. Atomic admission check + unique slot_id lease acquisition
--    Serializes, checks lockouts, and counts active slots across BOTH primary and secondary versions.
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

  -- Non-blocking distributed risk signal across primary + optional secondary key version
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

-- 2. Bounded lease renewal heartbeat (capped at <= 15s per renewal, <= 60s total lifetime)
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

-- 3. Serialized atomic failure recording (mirrored across primary + optional secondary key version) + token-specific slot release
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

-- 4. Serialized clear of ONLY ip_email lockout row(s) + token-specific slot release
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

-- 5. Idempotent token-specific slot release for finally / error paths (0-row no-op if already released)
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

-- 6. Singleton-locked bounded stale-row cleanup for BOTH auth_login_lockouts and expired auth_login_slots
--    Uses advisory lock 804213 (distinct from 804211 storage quota and 804212 migrations).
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
```

---

## 4. Proposed Repository, Route & Cleanup Changes (`src/auth/authRepository.ts`, `src/auth/routes.ts` & `src/index.ts`)

1. **Exact execution order in `POST /api/auth/login` (`src/auth/routes.ts`):**
   - **Step 1:** Validate request shape (`400`).
   - **Step 2:** Run existing L1 in-memory `ipSprayLimiter` and `loginLimiter` (`429` + `Retry-After`).
   - **Step 3:** Call L2 `acquireLoginSlot(authPool, ip, normalizedEmail)` (passing primary + optional secondary key version/HMACs) **before** looking up the user. If `allowed === false`, return `429` + `Retry-After` with identical generic message (`too many login attempts; please try again later`). If `distributedRisk === true`, emit the structured security-event log (never hard-block clean IPs).
   - **Step 4:** Start a 4-second unref'd heartbeat timer calling `renewLoginSlot(authPool, slotId, 10)` (if renewal returns `false` or throws, stop timer and set `leaseLost = true`). Wrap Steps 5–7 in `try { ... } finally { clearInterval(heartbeat); if (slotId) await releaseLoginSlot(authPool, slotId).catch(() => undefined); }`.
   - **Step 5:** Lookup user (`findUserForLogin`). If user does not exist: run `verifyDummyPassword(password)`, call `recordLoginFailure(authPool, slotId, ip, normalizedEmail)` (passing primary + optional secondary `keyVersion`, `ipEmailKey`, and `emailKey` so dual-key counts mirror atomically), set `slotId = null`, and return `401` (or `429` + `Retry-After` if threshold crossed).
   - **Step 6:** Verify Argon2id password (`verifyPassword`), `user.userActive === true`, and `user.memberships.length > 0`. If any check fails: call `recordLoginFailure(authPool, slotId, ip, normalizedEmail)` (passing primary + optional secondary keys), set `slotId = null`, and return `401` (or `429` + `Retry-After` if threshold crossed).
   - **Step 7 (Lease validity & clear ordering):** If `leaseLost === true`, abort without issuing a session or refresh cookie (`503`). Otherwise, immediately **after** password, active-user, and active-membership validation succeed — and **before** checking optional `requestedInstituteId` — call `clearLoginLockout(authPool, slotId, ip, normalizedEmail)` (deletes `slotId` and `ip_email` lockout rows across primary + optional secondary key versions; preserves global `email` risk counter) and set `slotId = null`.
2. **Singleton-locked periodic cleanup (`src/index.ts`):**
   - Start a lightweight periodic cleanup timer on `authPool` (`auth_app_user`) in `src/index.ts` (e.g., every 15 minutes, `.unref()`'d, cleared on `SIGTERM`/`SIGINT`, disabled when `JOB_WORKER=off`) that invokes `auth_prune_stale_login_lockouts()`.
   - Because `auth_prune_stale_login_lockouts()` acquires `pg_try_advisory_xact_lock(804213)`, only one ECS task prunes at a time while concurrent tasks safely skip (`skipped = true`).
   - Do **not** route this cleanup through `src/application-jobs.ts`, which uses the application `pool` (`app_user`); `app_user` must retain zero `EXECUTE` privileges on `auth_*` functions.
3. **Why `POST /api/auth/select-institute` does not need L2 progressive lockout:**
   - Challenges are 256-bit cryptographically random tokens (`>= 2^256` keyspace), strictly single-use, expire in `<= 5 minutes` (enforced by PostgreSQL `CHECK` constraint in migration `008`), and are immediately revoked on any foreign-institute attempt (`auth_consume_login_challenge`). Existing L1 `challengeLimiter` (30 attempts / 15 min per IP) is sufficient against request flooding without adding redundant DB lock contention.
4. **Infrastructure PR boundary (Terraform & AWS Secrets Manager):**
   - Terraform (`infra/staging/*.tf`) and AWS Secrets Manager provisioning for `AUTH_LOCKOUT_HMAC_KEY` / `AUTH_LOCKOUT_HMAC_KEY_SECONDARY` are **explicitly excluded** from the `feature/progressive-login-lockout` application PR.
   - Any Terraform or Secrets Manager changes require confirmation that Saloni's Terraform state migration to the shared S3/DynamoDB backend (`infra/bootstrap/`) has completed, and will be delivered in a separate infrastructure PR afterward.

---

## 5. Planned Automated Test Coverage (`tests/lockout.test.ts` & `tests/auth.test.ts`)

Once approved and implemented, add tests verifying:
1. **Escalation:** failures 1–4 return `401`; failure 5 returns `429` + `Retry-After` (~30s); subsequent failures escalate 60s → 300s → 900s → capped at 1800s.
2. **Multi-instance enforcement & serialization races:**
   - Two separate `createApp(pool, { authPool })` instances share L2 PostgreSQL lockout state seamlessly.
   - **Admission racing with failure recording:** Holding the transaction on failure #5 (`auth_record_login_failure`) forces a concurrent `auth_acquire_login_slot()` to wait on `auth_lock_scope_keys` and observe the newly committed `locked_until` (returning `allowed = false`, never admitting post-lockout).
   - **Successful clear racing with failure recording:** Concurrent `auth_clear_login_lockout()` and `auth_record_login_failure()` serialize cleanly on `auth_lock_scope_keys` with zero deadlocks or lost updates.
3. **Renewable lease lifecycle, expiry & crash recovery:**
   - `auth_renew_login_slot()` extends `expires_at` up to `+15s` per heartbeat and stops returning `true` once the 60-second `acquired_at` hard ceiling is reached or after lease expiry.
   - Simulated crash (never calling release) automatically expires the slot after 10s so subsequent logins succeed.
   - Calling `auth_release_login_slot(slotId)` after `auth_record_login_failure(slotId, ...)` is an idempotent 0-row no-op that never decrements another request's slot.
   - If renewal fails (`leaseLost = true`), no session or refresh cookie is issued.
4. **Two-phase rolling HMAC key rotation, mirrored counters & rollback:**
   - **Alternating failures across overlapping Phase 1 (`PRIMARY=v1, SECONDARY=v2`) and Phase 2 (`PRIMARY=v2, SECONDARY=v1`) instances:** Failures 1, 3, 5 sent to a Phase 1 instance and failures 2, 4 sent to a Phase 2 instance mirror identical logical counts to both `v1` and `v2`, so the **5th total failure triggers the 30-second lockout** (no split-counter bypass), and the **10th total distributed failure** triggers `distributed_risk = true` without double-counting (`MAX`, never `SUM`).
   - **Concurrent admission, failure recording, and clearing across overlapping Phase 1 and Phase 2 instances:** Overlapping Phase 1 and Phase 2 tasks share **one** combined `p_max_in_flight = 2` slot limit across `v1` and `v2` (a 3rd concurrent request from either task is rejected with `429`), enforce active `v1`/`v2` lockouts across both task types, clear both `v1` and `v2` `ip_email` rows on success, and suffer zero deadlocks under reversed key order and multi-IP concurrent email failures.
   - **Phase 3 retirement & symmetric rollback:** Removing `SECONDARY=v1` after Phase 2 preserves exact `v2` counts and active lockouts; rolling back (`PRIMARY=v1, SECONDARY=v2`) preserves exact `v2` counts, active lockouts, and shared slot limits.
5. **No cross-IP victim DoS:** 10+ distributed failures on `email` emit structured `auth.login.distributed_risk` log (`distributed_risk = true`) without blocking clean IPs; DB `CHECK` constraint rejects non-null `locked_until` on `scope_type = 'email'`.
6. **IPv4-mapped IPv6 normalization:** `::ffff:203.0.113.10` and `203.0.113.20` share `203.0.113.0/24` while `::ffff:198.51.100.10` maps to `198.51.100.0/24`.
7. **Singleton-locked stale-row cleanup, input guards & DB role isolation:**
   - `auth_prune_stale_login_lockouts` deletes expired lockouts and expired slots in bounded batches (`skipped = false`).
   - While one transaction holds singleton advisory lock `804213`, a concurrent `auth_prune_stale_login_lockouts()` call immediately skips and returns `(0, 0, true)` without blocking.
   - Invalid/null `p_ip_email_key`, `p_key_version < 1`, duplicate `p_secondary_key_version = p_key_version`, or mismatched secondary parameters raise exceptions before `hashtextextended()`.
   - `auth_app_user` cannot execute `auth_lock_scope_keys` directly or touch either table directly; `app_user` has zero `EXECUTE` privileges.

---

## 6. Resolved & Remaining Decisions

- **Resolved — Cleanup scheduling:** Run `auth_prune_stale_login_lockouts()` via a periodic timer on `authPool` in `src/index.ts` (disabled when `JOB_WORKER=off`), guarded by PostgreSQL singleton advisory lock `804213` so multi-instance ECS deployments never contend.
- **Resolved — Infrastructure PR boundary:** Keep Terraform and AWS Secrets Manager changes out of the `feature/progressive-login-lockout` application PR until Saloni confirms that Terraform state migration to the shared S3/DynamoDB backend (`infra/bootstrap/`) is complete.
- **Remaining — Future step-up behavior beyond structured security-event logging:** Structured security-event logging is the approved safe initial behavior for `distributed_risk = true`. Any further step-up action (e.g., MFA/CAPTCHA step-up or lowered per-IP thresholds) requires separate product and security approval.
- **Remaining — Live RDS `rds_superuser` dry run & staging secret provisioning:** Before staging deployment (in the follow-up infra PR after state migration), provision `AUTH_LOCKOUT_HMAC_KEY` in AWS Secrets Manager and verify migration `009` ownership transfer (`GRANT auth_executor TO current_user`) against RDS PostgreSQL.

# Master Audit Report — Login Part 3.3: Password Reset Database and API

**Repository:** `Majidsiddque/CRM`
**Branch:** `feature/auth-password-reset`
**Audit Date:** 2026-12-09
**Audit Mode:** Strictly read-only (no application code, migrations, tests, or dependencies modified).

---

## 1. Executive Summary

Login Parts 1, 2, 3.1, and 3.2 are complete and merged into `main` (`b1b6f10`). The CRM already has production-grade Argon2id password hashing, HS256 JWT + live-DB session validation, refresh-token rotation with replay detection, progressive login lockout, `auth_executor` / `auth_app_user` database privilege separation, and single-use 24-hour invitation flows.

**Password reset is currently `NOT STARTED`:**
- No `auth_password_resets` table or password-reset migration exists.
- No database function exists to update `public.users.password_hash` or to revoke **all** sessions and refresh-token families for a `user_id` across all institutes (`auth_revoke_session` only revokes a single session/family).
- No password-reset API endpoints (`/request`, `/confirm`) or email delivery provider exist.

| Capability | Status | Evidence |
|---|---|---|
| Argon2id password hashing & validation | **COMPLETE** | `src/auth/password.ts:1-84` |
| 256-bit CSPRNG token & SHA-256 hashing helpers | **COMPLETE** | `src/auth/authRepository.ts` (`generateRefreshToken`, `hashRefreshToken`) |
| Live-DB JWT session validation (`requireAuth`) | **COMPLETE** | `src/auth/middleware.ts:57-92`, `db/migrations/005_auth_security_definer.sql:190-207` |
| Refresh-token rotation & replay detection | **COMPLETE** | `db/migrations/005_auth_security_definer.sql:215-334` |
| Single-session logout revocation | **COMPLETE** | `db/migrations/005_auth_security_definer.sql:337-381` |
| Account-wide session & refresh-family revocation | **NOT STARTED** | No `WHERE user_id = ...` revocation function exists |
| Password update DB function | **NOT STARTED** | No `UPDATE public.users SET password_hash = ...` function exists |
| Password reset table & migration (`012`) | **NOT STARTED** | Latest migration is `011_auth_invitation_acceptance.sql` |
| `POST /api/auth/password-reset/request` | **NOT STARTED** | Not present in `src/auth/routes.ts` |
| `POST /api/auth/password-reset/confirm` | **NOT STARTED** | Not present in `src/auth/routes.ts` |
| Email delivery provider (SES / SMTP / etc.) | **MANUAL VERIFICATION REQUIRED** | No email provider configured; `src/messaging/types.ts:5` supports `'whatsapp' \| 'sms'` only |

---

## 2. Repository Snapshot

- **Current branch:** `feature/auth-password-reset`
- **HEAD commit:** `b1b6f10` (`Merge pull request #12 from Majidsiddque/feature/auth-invitation-acceptance`)
- **Recent commits:**
  - `b1b6f10` Merge PR #12 (`feature/auth-invitation-acceptance`)
  - `a1a8b16` `feat(auth): implement secure invitation acceptance`
  - `320c182` Merge PR #11 (`feature/auth-invitations-password-reset-sessions`)
  - `3357c4b` `feat(auth): add secure invitation creation`
  - `888632f` Merge PR #10 (`feature/progressive-login-lockout-integration`)
- **Staged / unstaged changes:** None (`git diff --stat` empty).
- **Untracked files:** `security-review-share/` (preserved untouched and excluded).

---

## 3. Existing Authentication Architecture

### Reusable Components (`COMPLETE`)
- **Dedicated Auth Pool:** `src/auth/authPool.ts:69-90` connects strictly as `auth_app_user` (`AUTH_DATABASE_URL`), fails closed if missing/malformed or using placeholder `change_me` in production, and supports RDS TLS CA certs.
- **Database Role Separation:**
  - `app_user` (`db/migrations/006_auth_runtime_role_and_db_authz.sql:7-8, 55-60`): zero direct auth table access, zero `EXECUTE` on `auth_*` functions.
  - `auth_executor` (`db/migrations/005_auth_security_definer.sql:20-48`): `NOLOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`, `NOINHERIT`; owns `auth_*` `SECURITY DEFINER` functions with `SET search_path = pg_catalog, pg_temp`; holds `SELECT, INSERT, UPDATE` on auth tables (no `DELETE`/`TRUNCATE`).
  - `auth_app_user` (`db/migrations/006_auth_runtime_role_and_db_authz.sql:22-50`): `LOGIN`, `NOBYPASSRLS`, `NOINHERIT`; zero direct table access; `EXECUTE` only on approved `auth_*` functions.
  - `auth_invitation_lookup` (`db/migrations/011_auth_invitation_acceptance.sql:28-65`): pattern for `FORCE RLS` single-row token-hash lookup.
- **User & Institute Model:** `db/migrations/004_user_authentication.sql:19-44`
  - `public.users` is **account-global** (`email` is globally unique, `password_hash` is single per user, `is_active` controls account status).
  - `public.institute_memberships` maps one `user_id` to one or more `institute_id`s with per-institute `role` (`ADMIN`, `STAFF`, `VIEWER`).
- **Session & Refresh Model:** `db/migrations/004_user_authentication.sql:56-96`
  - `public.auth_sessions` links `user_id`, `institute_id`, `membership_id`, and `family_id`, with `revoked_at` and `revoked_reason`.
  - `public.auth_refresh_tokens` stores 64-hex SHA-256 `token_hash` linked to `session_id` and `family_id`, with `consumed_at`, `replaced_by_token_id`, and `revoked_at`.
  - `requireAuth()` (`src/auth/middleware.ts:57-92`) verifies HS256 JWT (`src/auth/jwt.ts:57-90`) and calls `auth_validate_active_session()` live in PostgreSQL on every request (`s.revoked_at IS NULL AND s.expires_at > now() AND u.is_active = true AND m.is_active = true`).
- **Rate Limiting:** `src/auth/rateLimit.ts:14-57` provides zero-dependency in-memory sliding-window `createRateLimiter()`.
- **Central Guard Suites:**
  - `tests/auth.test.ts:860-1095` enforces strict inventory of `authTables`, `approvedFunctions`, `internalAuthFunctions`, `SECURITY DEFINER`, `search_path`, and privilege revocations.
  - `tests/tenant-guard.test.ts:35-75` enforces `AUTH_TABLES` and `PUBLIC_ROUTES` inventories.
  - `tests/migrations-runner.test.ts:18-78` verifies numbered migration ordering (`001`–`011`).
  - `.github/workflows/ci.yml:88-95` runs `npm run test:all` and `npm run test:isolation` on PostgreSQL 16.

---

## 4. Password Storage and Validation

Verified in `src/auth/password.ts:1-84` (**`COMPLETE`**):
- **Algorithm:** Argon2id (`argon2.argon2id`), `memoryCost: 19_456` (19 MiB), `timeCost: 2`, `parallelism: 1`, `hashLength: 32`, unique random salt per hash (`src/auth/password.ts:7-14, 51-54`).
- **Validation (`validatePasswordInput`, lines 32–46):**
  - Must be a `string`.
  - Length between `MIN_PASSWORD_LENGTH = 12` and `MAX_PASSWORD_LENGTH = 128` (no silent truncation).
  - Rejects default placeholder `change_me` (case-insensitive).
  - **Important API detail:** `validatePasswordInput()` **throws** an `Error` on invalid input and **returns** the validated password string on success. Callers must wrap it in `try/catch`.
- **Reuse requirement:** Password reset confirmation MUST reuse `validatePasswordInput()` and `hashPassword()` directly — never create a parallel hashing helper.

---

## 5. Password Reset Database Design (`NOT STARTED`)

### Global Account vs. Institute Tenancy Analysis
Because `public.users.password_hash` is **global across all institutes** (`db/migrations/004_user_authentication.sql:19-30`), a user with memberships in Institute A and Institute B has a single password. Tying a reset token to a single `institute_id` would be architecturally wrong (a user requesting a reset from the login page has no active institute context, and resetting their password affects all institutes).

**Decision:** `public.auth_password_resets` MUST be scoped to **`user_id`** (global user account), NOT `institute_id`, while still enforcing `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` and strict `auth_executor` privilege boundaries (see Section 10).

### Proposed Migration: `db/migrations/012_auth_password_resets.sql`

```sql
CREATE TABLE IF NOT EXISTS public.auth_password_resets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id),
  token_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  requested_ip VARCHAR(64),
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
```

### Required Indexes
1. `idx_auth_password_resets_user_id` on `(user_id)` — fast revocation of prior active tokens and audit queries.
2. `uq_auth_password_resets_active_user` **unique partial index** on `(user_id) WHERE consumed_at IS NULL AND revoked_at IS NULL` — guarantees at most **one** active unconsumed reset token per user at any time, preventing unbounded reset-row accumulation and serializing concurrent requests.
3. `idx_auth_password_resets_expires_at` on `(expires_at)` — supports future bounded stale-row cleanup.

### Token & Lifecycle Invariants
- **Entropy:** 256 bits via `generateRefreshToken()` (`crypto.randomBytes(32).toString('base64url')`).
- **Storage:** Only 64-character lowercase hex SHA-256 `token_hash` via `hashRefreshToken(rawToken)`. Raw tokens are never stored.
- **TTL:** Exactly 24 hours (`PASSWORD_RESET_TTL_SECONDS = 24 * 60 * 60` in `src/auth/config.ts`), enforced in PostgreSQL time (`v_now + make_interval(secs => p_ttl_seconds)` with `p_ttl_seconds BETWEEN 60 AND 86400`) and backed by `chk_auth_password_resets_max_lifetime`.
- **Replacement:** Creating a new reset token for an active user atomically revokes any existing unconsumed, unrevoked reset row for that `user_id` (`SET revoked_at = v_now`) before inserting the new row (under a `FOR UPDATE` lock on `public.users` to serialize concurrent reset requests cleanly without tripping `uq_auth_password_resets_active_user`).

---

## 6. Request API Design (`NOT STARTED`)

### Endpoint: `POST /api/auth/password-reset/request`
- **Auth:** Public (add to `PUBLIC_ROUTES` in `tests/tenant-guard.test.ts`).
- **Headers:** `Cache-Control: no-store`, `Pragma: no-cache` on every response.
- **Request Body:** `{ "email": "user@example.com" }`
- **Validation:** Reject missing/malformed email (`!EMAIL_RE.test(email.trim()) || email.trim().length > 255`) with `400 { "error": "valid email is required" }`.
- **Rate Limiting:**
  - Per source IP (`ip:${ip}`): e.g., 10 requests / 15 minutes (`passwordResetRequestIpRateLimiter`).
  - Per normalized email (`email:${normalizedEmail}`): e.g., 5 requests / 15 minutes (`passwordResetRequestEmailRateLimiter`) — prevents flooding a single user's inbox/reset rows across IPs.
  - Exceeding either limit returns `429` with `Retry-After`.
- **Anti-Enumeration Behavior:**
  - Regardless of whether the email exists, is inactive (`users.is_active = false`), or has zero active memberships, the endpoint MUST return the **exact same HTTP `200` status and JSON body**:
    ```json
    {
      "message": "If an account with that email exists, a password reset link has been sent."
    }
    ```
  - **Never** return the raw token, reset ID, or user existence flag in the HTTP response.
  - **Never** log the raw token or reset URL.
  - **Inactive accounts:** `auth_create_password_reset()` only creates a token when `u.is_active = true`; for unknown or inactive accounts it performs no insert and returns 0 rows, while the route still returns the identical `200` response.
  - **Timing mitigation:** Keep DB work minimal and consistent; optionally dispatch `delivery.deliver(...)` safely with error swallowing (logged without token/PII) so delivery failures never reveal account existence via `500` vs `200`.

---

## 7. Confirmation API Design (`NOT STARTED`)

### Endpoint: `POST /api/auth/password-reset/confirm`
- **Auth:** Public (add to `PUBLIC_ROUTES` in `tests/tenant-guard.test.ts`).
- **Headers:** `Cache-Control: no-store`, `Pragma: no-cache` on every response.
- **Rate Limiting:** Per source IP (`ip:${ip}`): e.g., 20 requests / 15 minutes (`passwordResetConfirmRateLimiter`), returning `429` + `Retry-After`.
- **Request Body:** `{ "token": "<raw-reset-token>", "password": "<new-password>" }`
- **Execution Sequence (applying Lesson M-1 from Part 3.2 to prevent Argon2id DoS):**
  1. Validate raw `token` format (`^[A-Za-z0-9_-]{32,128}$`) -> `400 { "error": "invalid or expired password reset token" }`.
  2. Validate `password` via existing `validatePasswordInput(password)` inside `try/catch` -> `400 { "error": err.message }`.
  3. Call non-consuming `validatePasswordResetToken(pool, trimmedToken)` -> if `null` (unknown, expired, revoked, or consumed, or inactive user), return `400 { "error": "invalid or expired password reset token" }` with **zero Argon2id work**.
  4. Hash password via existing Argon2id `hashPassword(validatedPassword)`.
  5. Call `completePasswordReset(pool, { rawToken: trimmedToken, passwordHash })` which independently re-validates under `FOR UPDATE`, updates `users.password_hash`, consumes the reset token, and revokes all sessions & refresh token families atomically.
  6. Clear any refresh cookie on the current browser (`clearRefreshCookie(res)`) as defense-in-depth, and return `200 { "message": "Password has been reset successfully. Please sign in with your new password." }`.
  7. **Do not** automatically issue a new access token or refresh cookie; the user must authenticate via `POST /api/auth/login` (enforcing progressive lockout and future MFA).

---

## 8. Delivery Architecture (`NOT STARTED` / `MANUAL VERIFICATION REQUIRED`)

### Assessment of Existing `src/messaging/`
Verified in `src/messaging/types.ts:5, 17-25`:
- `MessagingChannel` is `'whatsapp' | 'sms'` only.
- `SendMessageInput` requires `instituteId` (tenant-scoped business messaging).
- No email adapter, SMTP client, or AWS SES configuration exists in the repository.

**Recommendation:** Do **not** couple account-global email password resets to the tenant-scoped WhatsApp/SMS `MessagingService`. Instead, create a dedicated injectable abstraction `src/auth/passwordResetDelivery.ts`:

```ts
export interface PasswordResetDeliveryPayload {
  email: string;
  resetUrl: string;
  expiresAt: Date;
}

export interface PasswordResetDelivery {
  deliver(payload: PasswordResetDeliveryPayload): Promise<void>;
}
```

Separating the four concerns cleanly:
1. **Token generation:** `generateRefreshToken()` (256-bit CSPRNG in `authRepository.ts`).
2. **Reset link construction:** `buildPasswordResetUrl(baseUrl, rawToken)` using `PASSWORD_RESET_BASE_URL` (e.g., `${baseUrl}/reset-password?token=${encodeURIComponent(rawToken)}`).
3. **Delivery interface:** `PasswordResetDelivery` injected via `AuthRoutesOptions.passwordResetDelivery`. Default implementation is a safe no-op that logs a non-sensitive warning (`"password reset delivery provider not configured"`) with **zero raw token, URL, or email PII**.
4. **External provider delivery (`MANUAL VERIFICATION REQUIRED`):** Deferred until an email provider (e.g., Amazon SES) is selected, provisioned, and verified out-of-band.
   - **Deferred Timing & Durability Requirement (Review Finding M-2 — NOT YET IMPLEMENTED):** External email delivery MUST NOT be awaited synchronously in `POST /api/auth/password-reset/request` (which would introduce a measurable network-RTT timing side-channel distinguishing existing accounts from nonexistent/inactive accounts), nor dispatched via detached in-memory fire-and-forget promises (which lose messages on process restarts). When a real email provider is introduced, delivery MUST be dispatched through a **durable job/outbox mechanism** that survives process restarts, supports bounded retry/error handling, preserves identical public responses across existing/nonexistent/inactive accounts, and never logs or leaks raw tokens, reset URLs, plaintext emails, or raw provider errors.

---

## 9. Session and Refresh-Token Invalidation (`NOT STARTED`)

### Gap in Existing Code
`public.auth_revoke_session` (`db/migrations/005_auth_security_definer.sql:337-376`) revokes only **one** `auth_sessions` row and its single `family_id`. It cannot revoke all sessions across all institutes for a user.

### Required Atomic Account-Wide Invalidation
Inside `public.auth_complete_password_reset(p_token_hash TEXT, p_password_hash TEXT)` (single PostgreSQL transaction):
1. Lock the `auth_password_resets` row (`FOR UPDATE`) and verify `consumed_at IS NULL AND revoked_at IS NULL AND expires_at > v_now`.
2. Lock the `public.users` row (`FOR UPDATE`) and verify `is_active = true`.
3. Update `public.users SET password_hash = p_password_hash, updated_at = v_now WHERE id = v_reset.user_id`.
4. Mark the reset row consumed: `UPDATE public.auth_password_resets SET consumed_at = v_now WHERE id = v_reset.id AND consumed_at IS NULL AND revoked_at IS NULL` (`IF NOT FOUND` -> raise `P0002`).
5. Revoke any other active reset rows for that user (`revoked_at = v_now`).
6. Revoke **all** active sessions belonging to `v_reset.user_id` across **all** institutes:
   ```sql
   UPDATE public.auth_sessions
      SET revoked_at = COALESCE(revoked_at, v_now),
          revoked_reason = COALESCE(revoked_reason, 'password_reset')
    WHERE user_id = v_reset.user_id
      AND revoked_at IS NULL;
   ```
7. Revoke **all** unrevoked refresh tokens across **all** token families belonging to `v_reset.user_id`:
   ```sql
   UPDATE public.auth_refresh_tokens
      SET revoked_at = COALESCE(revoked_at, v_now)
    WHERE (
            session_id IN (SELECT id FROM public.auth_sessions WHERE user_id = v_reset.user_id)
            OR family_id IN (SELECT family_id FROM public.auth_sessions WHERE user_id = v_reset.user_id)
          )
      AND revoked_at IS NULL;
   ```
8. **Effects:**
   - Every active access JWT across every institute immediately fails `requireAuth()` -> `auth_validate_active_session()` (`401`).
   - Every unconsumed refresh cookie immediately fails `auth_rotate_refresh_token()` with `'revoked'` (`401`).
   - Any previously consumed refresh token presented later still triggers `'reuse_detected'` (`401`).
   - Other users' sessions and refresh tokens are completely untouched (`WHERE user_id = v_reset.user_id`).
   - If any step throws, the entire PostgreSQL transaction rolls back atomically (zero partial password updates or partial session revocations).

---

## 10. RLS and Database Privilege Design

### Table Security on `public.auth_password_resets`
- `ALTER TABLE public.auth_password_resets ENABLE ROW LEVEL SECURITY;`
- `ALTER TABLE public.auth_password_resets FORCE ROW LEVEL SECURITY;`
- `REVOKE ALL ON TABLE public.auth_password_resets FROM PUBLIC, app_user, auth_app_user;`
- `GRANT SELECT, INSERT, UPDATE ON TABLE public.auth_password_resets TO auth_executor;` (no `DELETE`, no `TRUNCATE`).
- **Context-scoped RLS policy for `auth_executor`:**
  ```sql
  CREATE POLICY password_reset_context_isolation ON public.auth_password_resets
    FOR ALL
    TO auth_executor
    USING (
      user_id = NULLIF(current_setting('app.password_reset_user_id', true), '')::uuid
      OR token_hash = NULLIF(current_setting('app.password_reset_token_hash', true), '')
    )
    WITH CHECK (
      user_id = NULLIF(current_setting('app.password_reset_user_id', true), '')::uuid
    );
  ```
  - `auth_create_password_reset(p_email, p_token_hash, p_ttl_seconds, p_requested_ip)` locks `users` by normalized email, sets transaction-local `app.password_reset_user_id = v_user_id`, revokes any prior active reset row, inserts the new row, and clears `app.password_reset_user_id` before returning.
  - `auth_validate_password_reset(p_token_hash)` sets transaction-local `app.password_reset_token_hash = p_token_hash`, checks active non-expired token + `users.is_active = true`, clears `app.password_reset_token_hash`, and returns validity without consuming.
  - `auth_complete_password_reset(p_token_hash, p_password_hash)` sets transaction-local `app.password_reset_token_hash = p_token_hash`, locks the reset row (`FOR UPDATE`), sets `app.password_reset_user_id = v_reset.user_id`, executes the atomic password update + consumption + account-wide session/refresh revocation, and clears both settings before returning.
- **Function Ownership & Grants:**
  - RDS preamble: `EXECUTE format('GRANT auth_executor TO %I', current_user);`
  - All 3 functions: `OWNER TO auth_executor`, `SECURITY DEFINER`, `SET search_path = pg_catalog, pg_temp`.
  - `REVOKE ALL ... FROM PUBLIC, app_user;`
  - `GRANT EXECUTE ... TO auth_app_user;`

---

## 11. Security Risks and Mitigations

| Risk | Severity | Mitigation |
|---|---|---|
| Account enumeration via `/request` status, message, or delivery error | High | Identical `200` response for existing, nonexistent, and inactive accounts; delivery errors caught and logged without PII/token |
| Unauthenticated Argon2id CPU/memory DoS on `/confirm` | High | Pre-validate token via non-consuming `validatePasswordResetToken()` before calling `hashPassword()`, then atomically re-validate under `FOR UPDATE` |
| Concurrent `/confirm` replay race | High | `SELECT ... FOR UPDATE` on `auth_password_resets` + `WHERE consumed_at IS NULL AND revoked_at IS NULL` + `IF NOT FOUND` abort |
| Stale sessions or refresh tokens surviving password reset | High | Atomic account-wide revocation of `auth_sessions` and `auth_refresh_tokens` across all institutes in `auth_complete_password_reset()` |
| Concurrent `/request` tripping unique active index | Medium | `SELECT id FROM public.users WHERE email = v_email FOR UPDATE` serializes concurrent requests for the same account before revoking prior token and inserting new token |
| Raw reset token leakage in HTTP responses, logs, or caches | High | `Cache-Control: no-store`, `Pragma: no-cache`, never returned in `/request` response, never logged, only SHA-256 hash stored |
| Progressive lockout interaction after password reset | Low | Password reset does not need to bypass login lockout; user signs in via `/api/auth/login` with new password (valid login clears `ip_email` lockout naturally) |

---

## 12. Required Implementation Files

### New Files
1. `db/migrations/012_auth_password_resets.sql` — Table, constraints, indexes, FORCE RLS, and 3 `SECURITY DEFINER` functions.
2. `src/auth/passwordResetDelivery.ts` — `PasswordResetDelivery` interface, `buildPasswordResetUrl()`, safe default no-op delivery, and test capture adapter.
3. `tests/auth-password-reset.test.ts` — Comprehensive PostgreSQL 16 + Express integration, security, concurrency, and session-invalidation tests.

### Modified Files
1. `src/auth/config.ts` — Add `PASSWORD_RESET_TTL_SECONDS = 24 * 60 * 60`.
2. `src/auth/authRepository.ts` — Add `createPasswordReset`, `validatePasswordResetToken`, `completePasswordReset`.
3. `src/auth/routes.ts` — Add `POST /api/auth/password-reset/request` and `POST /api/auth/password-reset/confirm`, rate limiters, and injectable `passwordResetDelivery` + `hashPasswordFn`.
4. `package.json` — Add `tests/auth-password-reset.test.ts` to `test:auth`.
5. `tests/auth.test.ts` — Add `public.auth_password_resets` to `authTables` and the 3 functions to `approvedFunctions`.
6. `tests/tenant-guard.test.ts` — Add `auth_password_resets` to `AUTH_TABLES` and `/request` + `/confirm` to `PUBLIC_ROUTES`.
7. `tests/migrations-runner.test.ts` — Update migration inventory to `001`–`012`.

---

## 13. Test Strategy

All database-backed tests run against disposable PostgreSQL 16 `crm_test` via Vitest (`npm run test:auth`, `npm run test:all`, `npm run test:isolation`):

- **Request:** Existing active account, nonexistent account, inactive account -> identical `200` body; invalid email (`400`); IP and per-email rate limiting (`429` + `Retry-After`); no token in HTTP response or console logs; `Cache-Control: no-store`; concurrent `/request` replaces prior active token cleanly.
- **Database & RLS:** Migration `012` idempotency + RDS preamble; SHA-256 hash-only storage; exact 24-hour TTL (`expires_at - created_at = 86400s`); `FORCE RLS` enabled; `app_user` and `auth_app_user` denied direct table access; `SECURITY DEFINER`, `auth_executor` owner, pinned `search_path`, least-privilege `EXECUTE` grants.
- **Confirmation:** Valid token + strong password updates Argon2id hash, old password fails `/login`, new password succeeds `/login`; invalid/malformed/expired/revoked/consumed tokens return uniform `400` with **zero Argon2id calls**; weak password rejected (`400`) without consuming token; concurrent `Promise.all` confirmation yields exactly one `200` and one `400`.
- **Session Security:** Multi-institute user with active sessions in Institute A and Institute B -> after `/confirm`, **all** access tokens across both institutes fail (`401`), **all** refresh tokens across both institutes fail (`401`), previously consumed refresh token still triggers replay detection, unrelated user's sessions remain active (`200`), and any DB failure rolls back password + token + sessions atomically.

---

## 14. Phased Implementation Roadmap

### Phase 3.3A — Password-Reset Database and Token Functions
- **Objective:** Implement migration `012_auth_password_resets.sql` (`auth_password_resets` table, `FORCE RLS`, `auth_create_password_reset`, `auth_validate_password_reset`, `auth_complete_password_reset`) and update central DB hardening inventories.
- **Reusable Code:** RDS preamble & `auth_executor` pattern (`005`–`011`).
- **Files:** `db/migrations/012_auth_password_resets.sql`, `tests/auth.test.ts`, `tests/tenant-guard.test.ts`, `tests/migrations-runner.test.ts`.
- **Dependencies:** Merged migrations `001`–`011`.
- **Acceptance Criteria:** Fresh & idempotent migration execution on PG 16 `crm_test`, FORCE RLS verified, `auth_app_user`/`app_user` privilege isolation verified.
- **Required Tests:** Migration idempotency, RLS enforcement, privilege denial, direct SQL function tests (TTL, replacement, `FOR UPDATE`, account-wide revocation).

### Phase 3.3B — Password-Reset Request API and Delivery Abstraction
- **Objective:** Implement `PasswordResetDelivery` abstraction, `createPasswordReset()` repository wrapper, and `POST /api/auth/password-reset/request`.
- **Reusable Code:** `generateRefreshToken`, `hashRefreshToken` (`src/auth/authRepository.ts`), `createRateLimiter` (`src/auth/rateLimit.ts`).
- **Files:** `src/auth/config.ts`, `src/auth/passwordResetDelivery.ts`, `src/auth/authRepository.ts`, `src/auth/routes.ts`.
- **Dependencies:** Phase 3.3A.
- **Acceptance Criteria:** Anti-enumeration `200` across all account states, IP + per-email rate limiting, `no-store` headers, zero raw token in response or logs.
- **Required Tests:** Existing/nonexistent/inactive parity, invalid email, rate limiting, no-token-in-response/logs, delivery abstraction unit & integration tests.

### Phase 3.4A — Password-Reset Token Validation and Confirmation Endpoint
- **Objective:** Implement `validatePasswordResetToken()` repository wrapper and `POST /api/auth/password-reset/confirm` pre-validation + input validation pipeline.
- **Reusable Code:** `validatePasswordInput` (`src/auth/password.ts`), `createRateLimiter` (`src/auth/rateLimit.ts`).
- **Files:** `src/auth/authRepository.ts`, `src/auth/routes.ts`.
- **Dependencies:** Phase 3.3A, 3.3B.
- **Acceptance Criteria:** Pre-validation rejects malformed/unknown/expired/revoked/consumed tokens (`400`) before Argon2id; weak passwords rejected (`400`) without consuming token.
- **Required Tests:** Uniform `400` across all invalid token states, zero Argon2id invocation on invalid tokens, weak password rejection.

### Phase 3.4B — Argon2id Password Update and Atomic Session/Refresh-Token Invalidation
- **Objective:** Wire `hashPassword()` and `completePasswordReset()` into `POST /api/auth/password-reset/confirm`, including `clearRefreshCookie(res)` and atomic multi-institute session/refresh-family invalidation.
- **Reusable Code:** `hashPassword` (`src/auth/password.ts`), `clearRefreshCookie` (`src/auth/cookies.ts`).
- **Files:** `src/auth/authRepository.ts`, `src/auth/routes.ts`.
- **Dependencies:** Phase 3.4A.
- **Acceptance Criteria:** Password updated with Argon2id, old password rejected, new password accepted, all sessions & refresh token families across all institutes immediately invalidated, no auto-login session issued.
- **Required Tests:** Old vs new password login, multi-institute session & refresh revocation, unrelated user unaffected, atomic rollback.

### Phase 3.4C — Integration, Security, and Concurrency Testing
- **Objective:** Complete full `tests/auth-password-reset.test.ts` suite, wire into `package.json` `test:auth`, and run full verification (`lint`, `typecheck`, `build`, `test:auth`, `test:all`, `test:isolation`, `git diff --check`).
- **Files:** `tests/auth-password-reset.test.ts`, `package.json`.
- **Dependencies:** Phases 3.3A–3.4B.
- **Acceptance Criteria:** 100% pass across all unit, auth, full, and isolation suites on disposable PostgreSQL 16 `crm_test`.

---

## 15. First Five Implementation Tasks (When Phase 3.3A Is Approved)

1. Create `db/migrations/012_auth_password_resets.sql` with `public.auth_password_resets`, constraints, partial unique active-user index, `FORCE ROW LEVEL SECURITY` context policy, and RDS ownership preamble.
2. Implement `auth_create_password_reset`, `auth_validate_password_reset`, and `auth_complete_password_reset` (`SECURITY DEFINER`, `auth_executor`, pinned `search_path`, `FOR UPDATE`, atomic account-wide session + refresh-token revocation).
3. Update `tests/auth.test.ts` (`authTables` + `approvedFunctions`), `tests/tenant-guard.test.ts` (`AUTH_TABLES`), and `tests/migrations-runner.test.ts` (`001`–`012`).
4. Add database-level unit/integration tests for migration `012` idempotency, FORCE RLS, privilege separation, 24-hour TTL, single-use consumption, and account-wide revocation.
5. Verify against disposable PostgreSQL 16 `crm_test` via `npm run lint`, `npm run typecheck`, `npm run build`, `npm run test:auth`, `npm run test:all`, and `npm run test:isolation`.

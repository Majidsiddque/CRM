# CRM Authentication & Account Security — AI Implementation Prompt Packet

Use this prompt to guide an AI engineering agent when extending or auditing authentication and account-security capabilities in the **Institute CRM** repository.

> **CRITICAL IMPLEMENTATION RULE:** Parts **A, B, C, and I** below are **already implemented and verified** in the repository. **Do NOT recreate, rewrite, or weaken them.** Only implement Parts **D, E, F, G, and H** (labeled `[MISSING — TO IMPLEMENT]`) as incremental extensions on top of the existing modules and migrations `001`–`008`.

---

## 1. Repository & Architecture Context (Actual Stack — Do Not Migrate)

- **Runtime & Language:** Node.js 22+, TypeScript (`strict`, ESM with `.js` import extensions), Express 5 (`src/app.ts`, `src/index.ts`).
- **Database:** PostgreSQL 16 using raw parameterized SQL via `pg` (`Pool` / `Client`). **No ORM, no NestJS rewrite.**
- **Dual-Pool Database Privilege Separation:**
  - **Application pool (`DATABASE_URL`, role `app_user`):** `NOSUPERUSER NOBYPASSRLS NOINHERIT`. Executes all tenant-scoped business queries inside `asInstitute(pool, req.auth.instituteId, ...)` (`src/db/tenant.ts`), enforced by PostgreSQL `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` (`inst_isolation` policy). `app_user` has **zero** direct access to auth tables and **zero** `EXECUTE` privilege on `auth_*` functions.
  - **Authentication pool (`AUTH_DATABASE_URL`, role `auth_app_user`):** `NOSUPERUSER NOBYPASSRLS NOINHERIT`. Has **zero** direct table privileges on `users`, `institute_memberships`, `auth_sessions`, `auth_refresh_tokens`, or `auth_login_challenges`; interacts with PostgreSQL **exclusively** through `SECURITY DEFINER` functions owned by `NOLOGIN` role `auth_executor` with pinned `SET search_path = pg_catalog, pg_temp`.
- **Existing Authentication Modules (extend these — do not duplicate or bypass):**
  - `src/auth/config.ts` — TTL constants (`15m` access JWT, `7d` refresh token, `5m` login challenge), role allowlist (`ADMIN`, `STAFF`, `VIEWER`), `getAuthJwtConfig()`, `isProductionEnv()`.
  - `src/auth/password.ts` — Argon2id hashing/verification (`memoryCost: 19456`, `timeCost: 2`, `parallelism: 1`, `hashLength: 32`), password length bounds (`12–128` chars), `verifyDummyPassword()`.
  - `src/auth/jwt.ts` — `jose` HS256 signing and verification with explicit algorithm allowlist (`['HS256']`), `iss`/`aud`/`sub`/`sid`/`jti` claims.
  - `src/auth/cookies.ts` — `HttpOnly`, `SameSite=Lax`, `Secure` (production/HTTPS), `Path=/api/auth` refresh cookie handling; fail-closed `parseCookies()` with `try/catch` around `decodeURIComponent`; strict `Origin`/`Referer` CSRF validation (`AUTH_ALLOWED_ORIGINS`).
  - `src/auth/middleware.ts` — `requireAuth` (verifies JWT signature + live DB session/membership on every request), `requireRole(...)`, constant-time `verifyConstantTimeToken()` / `requireOps`.
  - `src/auth/rateLimit.ts` — In-memory sliding-window burst limiter (`loginLimiter`, `ipSprayLimiter`, `challengeLimiter`).
  - `src/auth/authPool.ts` — `getApplicationDatabaseUrl()`, `getAuthDatabaseUrl()`, `createAuthPool()` with `RDS_CA_CERT_PATH` TLS support and production placeholder-password (`change_me`) rejection.
  - `src/auth/authRepository.ts` — Thin typed wrapper calling `public.auth_*` `SECURITY DEFINER` functions.
  - `src/auth/routes.ts` — `/api/auth/login`, `/api/auth/select-institute`, `/api/auth/refresh`, `/api/auth/logout`, `/api/auth/me`, `/api/auth/users`.
  - **Existing Migrations (never modify `001`–`008`; add new numbered migrations `009+`):**
    - `db/migrations/004_user_authentication.sql`
    - `db/migrations/005_auth_security_definer.sql`
    - `db/migrations/006_auth_runtime_role_and_db_authz.sql`
    - `db/migrations/007_auth_login_challenges.sql`
    - `db/migrations/008_auth_login_challenge_hardening.sql`

---

## 2. Authentication & Security Requirements (Implementation Status Explicit)

### A. Password Security (Argon2id) — `[IMPLEMENTED — PRESERVE]`
- Preserve Argon2id (`memoryCost >= 19456` KiB, `timeCost >= 2`, `parallelism = 1`, `hashLength = 32`, unique cryptographic salt per password) in `src/auth/password.ts`.
- Preserve `12 <= password.length <= 128` characters (no silent truncation) and `verifyDummyPassword()` on unknown-email logins.
- Never store, log, or return plaintext passwords or password hashes.

### B. Login, Multi-Institute Selection & JWT Access Tokens — `[IMPLEMENTED — PRESERVE]`
- Preserve `POST /api/auth/login`, `POST /api/auth/select-institute`, and `src/auth/jwt.ts` (`15m` HS256 JWT via `jose` with `['HS256']` allowlist, `sub`, `sid`, `jti`, `iss`, `aud`).
- Preserve 256-bit single-use SHA-256 hashed 5-minute multi-institute login challenges (`auth_login_challenges` + migration `008` DB `CHECK` constraint and foreign-institute revocation).
- **Important:** Multi-institute selection is an institute-scoping step, **NOT Multi-Factor Authentication (MFA)**.
- Never trust client-supplied `x-institute-id` headers; always derive `instituteId` and `role` from the server-verified active session + membership.

### C. Refresh-Token Rotation & Reuse Detection — `[IMPLEMENTED — PRESERVE]`
- Preserve `HttpOnly`, `SameSite=Lax`, `Secure` (production/HTTPS), `Path=/api/auth` refresh cookies (`256`-bit entropy, SHA-256 hash stored in `auth_refresh_tokens`).
- Preserve atomic single-use rotation on `POST /api/auth/refresh`, full `family_id` + session revocation on replay, and `Origin`/`Referer` CSRF validation (`AUTH_ALLOWED_ORIGINS`).

### D. Progressive Login Lockout (Multi-Instance Safe) — `[MISSING — TO IMPLEMENT]`
- Implement according to `docs/PROGRESSIVE_LOGIN_LOCKOUT_DESIGN.md` (new migration `009+` owned by `auth_executor`).
- Retain `src/auth/rateLimit.ts` as L1 fast in-memory burst protection; layer PostgreSQL-backed L2 lockout using `HMAC-SHA256` keyed with dedicated `AUTH_LOCKOUT_HMAC_KEY` (`>= 32` random bytes, startup fails closed in production when missing or short) + `AUTH_LOCKOUT_HMAC_KEY_VERSION`, and optional `AUTH_LOCKOUT_HMAC_KEY_SECONDARY` + `AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION` for three-phase zero-downtime rolling ECS rotation (Phase 1: primary K1, secondary K2 → Phase 2: primary K2, secondary K1 → Phase 3: retire K1 only after `>= 2 hours` and all active lockouts/decay records using K1 are irrelevant; symmetric rollback by swapping primary/secondary).
- Enforce hard blocking (`429` + `Retry-After`, escalating 30s → 60s → 300s → 900s → capped at 1800s) **only on the `ip_email` scope** (with `node:net` `isIP()` validation and IPv4-mapped IPv6 `::ffff:` stripping before `/24` or `/48` bucketing). Cross-IP account-wide hard lockout is **explicitly prohibited**; treat the global `email` counter strictly as a non-blocking distributed-risk signal emitting structured security-event logs initially (any further step-up behavior requires separate approval).
- Use dedicated renewable token-specific slot leases (`public.auth_login_slots` with unique `slot_id UUID`, `<= 15s` per-heartbeat lease via `auth_renew_login_slot`, `<= 60s` absolute lifetime ceiling, idempotent `DELETE WHERE slot_id = p_slot_id`, consistent sorted advisory locking via `auth_lock_ip_email_keys`, best-effort distributed admission bound `<= 2` shared across primary + secondary key versions, failing closed without issuing a session if `leaseLost`) and bounded stale-row cleanup (`auth_prune_stale_login_lockouts`).

### E. Invitation Links (`POST /api/auth/invitations`, `POST /api/auth/invitations/accept`) — `[MISSING — TO IMPLEMENT]`
- Only an authenticated `ADMIN` (verified both in Express middleware and inside a DB `SECURITY DEFINER` function against an active `ADMIN` session in the target institute) may create an invitation.
- Generate `>= 256`-bit cryptographically random tokens; persist only SHA-256 hashes with **strict DB-enforced maximum expiry of `<= 24 hours`** (`CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '24 hours')`), `institute_id`, `role`, `invited_email`, `created_by_user_id`, `consumed_at`, and `revoked_at`.
- Acceptance must atomically consume the invitation inside a single transaction, validate password policy, hash with Argon2id, create or link the user + `institute_memberships`, and reject replayed, expired, or revoked tokens.

### F. Password-Reset Links (`POST /api/auth/password-reset/request`, `POST /api/auth/password-reset/confirm`) — `[MISSING — TO IMPLEMENT]`
- `request` must always return a generic `200`/`202` response regardless of whether the email exists, with rate limiting per IP and per normalized email.
- Generate `>= 256`-bit random reset tokens; store only SHA-256 hashes with **DB-enforced expiry aligned to the project's 24-hour maximum requirement** (`CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '24 hours')`), single-use `consumed_at`, and `revoked_at`. *(Do not silently shorten below 24 hours without explicit product approval.)*
- `confirm` must atomically consume the token, validate new password policy, update `users.password_hash` with Argon2id, **revoke all active `auth_sessions` and `auth_refresh_tokens` for that user**, and clear any active `ip_email` login lockout.

### G. Active-Session Management & Sign-Out of Other Devices — `[MISSING — TO IMPLEMENT]`
- `GET /api/auth/sessions` — returns the authenticated user's active sessions (`id`, `instituteId`, `userAgent`, `ipAddress`, `createdAt`, `lastUsedAt`, `expiresAt`, `isCurrent`) via an `auth_executor` `SECURITY DEFINER` function; never returns token hashes.
- `DELETE /api/auth/sessions/:sessionId` — revokes a specific session owned by the authenticated user (rejects foreign `sessionId` with `404`/`403` without leaking existence).
- `POST /api/auth/sessions/revoke-others` — revokes all active sessions and refresh tokens for `req.auth.userId` **except** `req.auth.sessionId`, returning the count of revoked sessions.

### H. Multi-Factor Authentication (MFA — Verification Code, Mandatory for ADMIN & Owners) — `[MISSING — TO IMPLEMENT]`
- **Mandatory policy:** MFA is **mandatory for all `ADMIN` and owner accounts** (and optional/configurable for `STAFF`/`VIEWER`). Multi-institute selection is **NOT** MFA and must never satisfy MFA requirements.
- Support RFC 6238 TOTP (6-digit verification code, 30-second step, `+-1` window skew) with envelope-encrypted TOTP secrets at rest using a dedicated `AUTH_MFA_ENCRYPTION_KEY` (`>= 32` random bytes, never plaintext in DB) and single-use SHA-256 hashed recovery/backup codes (`>= 8` codes).
- **Required Login Ordering (strict sequence):**
  1. **Password verification** (Argon2id) + active user & membership validation.
  2. **MFA verification or mandatory enrollment gate:**
     - If MFA is enabled: issue a short-lived (`<= 5 minutes`), single-use SHA-256 hashed `mfa_challenge`; do **not** create a session or refresh cookie until the verification code (or backup code) succeeds.
     - If the user has an `ADMIN`/owner role and has **not yet enrolled** in MFA: issue a scoped short-lived `mfa_enrollment_required` challenge permitting **only** MFA setup + verification before full CRM access is granted.
  3. **Institute selection (if applicable):** If the user has multiple active memberships and did not specify a valid `instituteId`, issue the existing single-use 5-minute `auth_login_challenges` flow (`POST /api/auth/select-institute`).
  4. **Final session & refresh-cookie issuance:** Only after Steps 1–3 succeed, create `auth_sessions`, set the `HttpOnly` refresh cookie, and return the 15-minute JWT access token.
- Disabling MFA (non-ADMIN only) or regenerating backup codes requires step-up verification (current password + valid verification code) and revokes other active sessions.

### I. Role-Based Access Control (RBAC) & Tenant Isolation — `[IMPLEMENTED — PRESERVE]`
- Preserve `ADMIN`, `STAFF`, and `VIEWER` RBAC enforcement via `requireAuth` + `requireRole(...)`.
- Preserve `FORCE ROW LEVEL SECURITY` (`inst_isolation`) on every tenant-scoped table (`db/migrations/001_tenant_table_helper.sql`) and strict `auth_app_user` / `app_user` / `auth_executor` separation.

---

## 3. Required Automated Tests (Vitest + Disposable `crm_test`)

Every new feature (`D`–`H`) must include automated tests using `getTestDatabaseUrl()` (`crm_test` only — never `DATABASE_URL`) and `getTestAuthDatabaseUrl()`:
1. **Progressive Lockout (D):** `ip_email` escalation, `Retry-After`, multi-instance DB enforcement, no cross-IP victim DoS, IPv4-mapped IPv6 normalization, concurrent in-flight admission cap, stale-row cleanup, non-enumeration.
2. **Invitations & Password Reset (E, F):** ADMIN-only invite creation (including DB-level actor check), `<= 24h` DB `CHECK` constraint enforcement, single-use atomic consumption, expiry, replay rejection, password-reset non-enumeration, global session revocation on password reset.
3. **Session Management & MFA (G, H):** list active sessions, revoke single session, cross-user revocation blocked, sign-out of other devices keeps current session active, mandatory MFA gate for `ADMIN`/owner accounts, login ordering (`password` → `MFA` → `institute selection` → `session`), TOTP verification, backup-code single-use consumption, replay rejection.
4. **Full Regression:** `npm run lint`, `npm run typecheck`, `npm run build`, `npm run test:all`, and `npm run test:isolation` must all exit `0`.

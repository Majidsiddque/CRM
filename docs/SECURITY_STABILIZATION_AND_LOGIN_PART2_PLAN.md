# Security Stabilization & Login Part 2 Completion — Implementation Plan

**Repository:** `Majidsiddque/CRM`
**Branch:** `feature/progressive-login-lockout-integration` (HEAD `df7cb90`)
**Date:** 2026-12-07
**Source of Truth:** Master Repository Audit (`master-repository-audit.md`) + live read-only repository verification
**Status:** Login Part 2 Commit 3 implemented and remediated on branch `feature/progressive-login-lockout-integration` (application code, `.gitignore`, and tests updated; Terraform/AWS infrastructure intentionally untouched; `security-review-share/` left untouched and unstaged).

---

## 1. Task 1 — Verification of Critical Security Findings

### 1.1 Staging attendance endpoint accepted unauthenticated requests
- **Current code & IaC status (FIXED IN REPOSITORY):**
  - [src/punches.ts](file:///c:/computer%20science/DeepshiTech/CRM/src/punches.ts#L45-L61) (`requireDeviceAuth`) enforces `x-device-token` via constant-time comparison (`verifyConstantTimeToken`), strips `?token=` before persistence (`sanitizeUrlForStorage`), and **fails closed** with `HTTP 503 DEVICE_AUTH_NOT_CONFIGURED` when `NODE_ENV=production` and `ATTENDANCE_DEVICE_TOKEN` is unset.
  - [infra/staging/database.tf](file:///c:/computer%20science/DeepshiTech/CRM/infra/staging/database.tf#L113-L117) defines `crm-staging/attendance-device-token` in Secrets Manager; [infra/staging/main.tf](file:///c:/computer%20science/DeepshiTech/CRM/infra/staging/main.tf#L335-L354) injects `NODE_ENV=production` and `ATTENDANCE_DEVICE_TOKEN`; [.github/workflows/ci.yml](file:///c:/computer%20science/DeepshiTech/CRM/.github/workflows/ci.yml#L188-L262) blocks `deploy-staging` if either is missing.
- **Why Dec 1 staging accepted unauthenticated requests:**
  - [docs/evidence/staging-attendance-2026-12-01.md](file:///c:/computer%20science/DeepshiTech/CRM/docs/evidence/staging-attendance-2026-12-01.md#L7-L9) records `ATTENDANCE_TOKEN_IN_TASK_ENV=False`, `ATTENDANCE_TOKEN_IN_TASK_SECRETS=False`, `ATTENDANCE_SECRET_NAMES=0` on the Dec 1 deployed ECS task — meaning staging was still running an older task revision before the Terraform/CI hardening was applied.
- **Current live status:** **UNVERIFIED** (AWS STS was unreachable on Dec 6; do not assume Dec 1 reflects today's live task).
- **Safe remediation:** After Terraform state migration, confirm `crm-staging/attendance-device-token` has a 32-byte random `AWSCURRENT` value in Secrets Manager, confirm the live `crm-staging-backend` ECS task definition has `NODE_ENV=production` + `ATTENDANCE_DEVICE_TOKEN`, and re-run `node scripts/fake-machine.mjs --no-token` against staging to verify `HTTP 401 UNAUTHORIZED`.

### 1.2 Committed staging database reports & operational metadata
- **Verified still present in `HEAD` (`df7cb90`):**
  - `docs/evidence/staging-db-report-2026-12-01.txt` (~190 KB) and `docs/evidence/staging-payment-db-report-2026-12-01.txt` contain:
    - AWS Account ID (`[REDACTED_ACCOUNT_ID]`) inside an ECS task ARN.
    - Live staging ALB hostname (`[REDACTED_ALB_DNS]`).
    - Public client/operator IP addresses in `x-forwarded-for` headers (`[REDACTED_IP]`), AWS X-Ray trace IDs, raw base64 attendance payloads, internal S3 object keys, and job/payment IDs.
    - **No** database passwords, JWT signing keys, or `x-device-token` values were found in the inspected headers.
  - `docs/evidence/staging-attendance-no-token-2026-12-01.txt` contains the live staging ALB URL and documents the unauthenticated `HTTP 200 OK` acceptance.
  - `docs/evidence/local-verification-2026-12-06.md` contains a developer's local Windows path (`C:\Users\[REDACTED]\Downloads\...`).
  - `infra/bootstrap/README.md` contains an AWS account-specific Terraform state bucket name. A historical infrastructure summary with additional account and endpoint details has been removed.
- **Safe remediation (requires explicit approval; do NOT rewrite Git history without team sign-off):**
  - Replace the raw 190 KB dumps in a dedicated cleanup PR with concise redacted summaries (redacting account ID, ALB DNS, public IPs, trace IDs, and local usernames). Keep history intact unless the repo owner explicitly approves a coordinated `git filter-repo` rewrite.

### 1.3 `.gitignore` UTF-16LE NUL byte corruption
- **Verified still present in `HEAD` (`df7cb90`):**
  - Commit `f9f29a3` appended `work/` using PowerShell UTF-16LE (`77 00 6f 00 72 00 6b 00 2f 00 0d 00 0a 00`), introducing **7 NUL bytes** (`269 -> 300` bytes).
  - Empirically verified with `git check-ignore -v`:
    - `git check-ignore -v work/test.txt` → exit `1` (**`work/` is NOT ignored**).
    - `git check-ignore -v w` → `.gitignore:18:w` (exit `0` — **Git stops at the first NUL byte and mistakenly ignores literal `w`**).
  - Existing lines 1–17 (`node_modules`, `dist`, `.env`, `infra/**/.terraform/`, `infra/**/*.tfstate*`, `infra/**/terraform.tfvars`) still work, and `infra/staging/.terraform.lock.hcl` remains tracked in Git.
- **Minimal UTF-8 correction:** Rewrite `.gitignore` as clean UTF-8 (no BOM, zero NUL bytes) with `work/` on line 18.

### 1.4 Untracked `security-review-share/` directory
- **Verified contents (23 static files, all dated `2026-11-30 17:41`):**
  - Stale pre-PR export bundle containing older snapshots of `db/migrations/004`–`008`, `src/auth/*`, `src/app.ts`, `src/punches.ts`, `public/auth-client.js`, `public/crm.html`, `public/pay.html`, `scripts/bootstrap-admin.mjs`, `tests/auth.test.ts`, `tests/frontend-auth.test.ts`, `tests/helpers/testAuth.ts`, `docs/AUTHENTICATION.md`, and `AUTHENTICATION_SECURITY_*.md`.
  - **Contains zero `.env` files, zero `.tfstate` files, zero private keys, and zero new/unmerged implementation work** (all contained code is already merged and superseded on `main`).
- **Safe remediation:** Do not commit `security-review-share/`. With your approval, move/archive it outside the repository (or delete it locally) so `git status` stays clean.

---

## 2. Task 3 — Login Part 2 Progressive Lockout Integration Assessment

### Already Implemented & Preserved (Do NOT Reimplement)
1. **Migration `009`** ([009_auth_progressive_login_lockout.sql](file:///c:/computer%20science/DeepshiTech/CRM/db/migrations/009_auth_progressive_login_lockout.sql)):
   - Tables `public.auth_login_lockouts` & `public.auth_login_slots` with `CHECK` constraints (`<= 30m` lockout, `email` `locked_until IS NULL`, `<= 15s` renewal window, `<= 60s` absolute lifetime).
   - 7 `SECURITY DEFINER` functions owned by `auth_executor` (`SET search_path = pg_catalog, pg_temp`), mirrored dual-key HMAC writes with `MAX` reads, canonical ascending advisory locks (`auth_lock_scope_keys`), and singleton-locked cleanup (`804213`, returning `skipped BOOLEAN`).
2. **HMAC Config & IP Bucketing** ([src/auth/lockoutConfig.ts](file:///c:/computer%20science/DeepshiTech/CRM/src/auth/lockoutConfig.ts)):
   - `getLockoutHmacConfig(env)`, `normalizeIpBucket(rawIp)` (IPv4 `/24`, IPv6 `/48`, IPv4-mapped IPv6 stripped to IPv4 `/24`), `computeLockoutKeys(config, rawIp, email)`.
3. **Repository Wrappers** ([src/auth/authRepository.ts](file:///c:/computer%20science/DeepshiTech/CRM/src/auth/authRepository.ts#L418-L622)):
   - `acquireLoginSlot`, `renewLoginSlot`, `recordLoginFailure`, `clearLoginLockout`, `releaseLoginSlot`, `pruneStaleLoginLockouts`.
4. **DB & Repo Test Suites:** [tests/lockout-db.test.ts](file:///c:/computer%20science/DeepshiTech/CRM/tests/lockout-db.test.ts) (17 tests) and [tests/lockout-config-repo.test.ts](file:///c:/computer%20science/DeepshiTech/CRM/tests/lockout-config-repo.test.ts) (8 tests).

### Exact Remaining Integration Work (Commit 3)
1. **`src/auth/routes.ts` (`POST /api/auth/login`):**
   - Extend `AuthRoutesOptions` with optional `lockoutConfig?: LockoutHmacConfig`, `lockoutHeartbeatMs?: number` (default `4000`), `lockoutLeaseSeconds?: number` (default `10`), `lockoutMaxInFlight?: number` (default `2`), and `onSecurityEvent?: (event: Record<string, unknown>) => void` (default structured `console.warn(JSON.stringify(...))`).
   - Resolve config lazily via `const resolveLockoutConfig = () => options.lockoutConfig ?? getLockoutHmacConfig(process.env);` (so existing non-auth test suites calling `createApp(pool)` without `AUTH_LOCKOUT_HMAC_KEY` continue to work, while `src/index.ts` validates eagerly at boot!).
   - Wire the exact 7-step flow from [PROGRESSIVE_LOGIN_LOCKOUT_DESIGN.md](file:///c:/computer%20science/DeepshiTech/CRM/docs/PROGRESSIVE_LOGIN_LOCKOUT_DESIGN.md):
     1. Validate request shape (`400`).
     2. Run existing L1 in-memory `ipSprayLimiter` and `loginLimiter` (`429` + `Retry-After`) — preserved intact.
     3. Compute `keys = computeLockoutKeys(resolveLockoutConfig(), ip, normalizedEmail)` and call `acquireLoginSlot(pool, { keys, maxInFlight, leaseSeconds })` **before** `findUserForLogin()`.
        - If `distributedRisk === true`, emit structured log `{ event: 'auth.login.distributed_risk', emailKeyPrefix: keys.emailKey.slice(0, 8), ipBucket: keys.ipBucket, keyVersion: keys.keyVersion, timestamp }` (never plaintext email, raw IP, or full HMAC; never hard-block clean IPs).
        - If `allowed === false`, return `429` + `Retry-After: String(retryAfterSeconds)` with generic `{ error: 'too many login attempts; please try again later' }`.
     4. Start an unref'd `setInterval` every `lockoutHeartbeatMs` (default `4000ms`) calling `renewLoginSlot(pool, slotId, leaseSeconds)` with an in-flight overlap guard; if renewal returns `false` or throws, stop the timer and set `leaseLost = true`. Wrap Steps 5–7 in `try { ... } finally { stopHeartbeat(); if (slotId) await releaseLoginSlot(pool, slotId).catch(() => undefined); }`.
     5. Lookup user (`findUserForLogin`). If not found: run `verifyDummyPassword(password)`, call `recordLoginFailure(pool, { slotId, keys })`, set `slotId = null`, emit `auth.login.distributed_risk` if newly triggered, and return `429` + `Retry-After` if `isLocked === true` else `401` (`invalid email or password`).
     6. Verify Argon2id password (`verifyPassword`), `user.userActive === true`, and `user.memberships.length > 0`. If any fails: call `recordLoginFailure(pool, { slotId, keys })`, set `slotId = null`, emit `auth.login.distributed_risk` if triggered, and return `429` + `Retry-After` if `isLocked === true` else `401`.
     7. **Lease-loss guard & clear ordering:** If `leaseLost === true`, refuse to issue a session, login challenge, or refresh cookie and return `503` (`{ error: 'login temporarily unavailable; please try again' }`). Otherwise, **immediately after** credential/membership validation succeeds and **before** checking `requestedInstituteId`, call `clearLoginLockout(pool, { slotId, keys })` (clears `ip_email` across primary + secondary versions; preserves global `email` risk counter) and set `slotId = null`.
   - Preserve `POST /api/auth/select-institute`, `/refresh`, `/logout`, `/me`, `/register` unchanged.
2. **`src/index.ts` (Startup fail-closed validation + singleton cleanup timer):**
   - Eagerly validate `const lockoutConfig = getLockoutHmacConfig(process.env);` at startup (fails closed in production if missing, `< 32` bytes, placeholder, or invalid rotation config) and pass `{ authPool, auth: { lockoutConfig } }` into `createApp()`.
   - Start a periodic unref'd cleanup timer (`15 * 60 * 1000` ms) on `authPool` calling `pruneStaleLoginLockouts(authPool)` (disabled when `JOB_WORKER=off`, cleared cleanly on `SIGTERM`/`SIGINT`). Do **not** route through `src/application-jobs.ts` (`app_user` must retain zero `EXECUTE` on `auth_*`).
3. **Existing test alignment (`tests/auth.test.ts`):**
   - Check the existing burst rate-limit test in `tests/auth.test.ts` (`rejects logout session reuse, wrong password, unknown email, disabled account, missing membership, and rate-limits bursts`) — ensure it accounts for L2 triggering `429` at the 5th failed password for the same `(ip, email)` while still exercising L1 burst protection.

---

## 3. Task 4 — Disposable PostgreSQL 16 Test Strategy

Never use staging, production, or the local dev database (`127.0.0.1:55432/postgres`) for automated tests. Use ONLY the ephemeral tmpfs `crm_test` container on `127.0.0.1:55433` per [TESTING.md](file:///c:/computer%20science/DeepshiTech/CRM/TESTING.md):

```powershell
# 1. Start fresh ephemeral PostgreSQL 16 test database (tmpfs, port 55433)
docker run -d --name crm-test-db `
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=pg -e POSTGRES_DB=crm_test `
  -p 127.0.0.1:55433:5432 --tmpfs /var/lib/postgresql/data postgres:16

# 2. Apply baseline schema, run migrations 001..009 twice (idempotency check), set auth_app_user password, seed
Get-Content db\schema.sql -Raw | docker exec -i crm-test-db psql -U postgres -d crm_test -v ON_ERROR_STOP=1
$env:MIGRATION_DATABASE_URL = 'postgres://postgres:pg@127.0.0.1:55433/crm_test'
node scripts/run-migrations.mjs
node scripts/run-migrations.mjs
Remove-Item Env:MIGRATION_DATABASE_URL
docker exec crm-test-db psql -U postgres -d crm_test -v ON_ERROR_STOP=1 -c "ALTER ROLE auth_app_user WITH PASSWORD 'auth_test_pw';"
Get-Content db\seed.sql -Raw | docker exec -i crm-test-db psql -U postgres -d crm_test -v ON_ERROR_STOP=1

# 3. Run full auth, lockout, messaging, API, and tenant-isolation suites
$env:TEST_DATABASE_URL = 'postgres://app_user:change_me@127.0.0.1:55433/crm_test'
$env:TEST_AUTH_DATABASE_URL = 'postgres://auth_app_user:auth_test_pw@127.0.0.1:55433/crm_test'
npm run test:all
npm run test:isolation
npm run lint
npm run typecheck
npm run build

# 4. Tear down disposable container
docker rm -f crm-test-db
```

---

## 4. Task 5 — Concrete Implementation Plan (Awaiting Approval)

### 4.1 Exact Files Requiring Changes
| File | Scope | Change |
| --- | --- | --- |
| `.gitignore` | Hygiene (Commit A) | Rewrite as clean UTF-8 (remove 7 NUL bytes so `work/` is ignored and file is non-binary). |
| `src/auth/routes.ts` | Login Part 2 (Commit B) | Wire L2 slot acquire, 4s heartbeat + `leaseLost` guard, failure recording, `ip_email`-only clear, `finally` release, and structured `auth.login.distributed_risk` logging into `POST /api/auth/login`. |
| `src/index.ts` | Login Part 2 (Commit B) | Eager `getLockoutHmacConfig(process.env)` startup validation + periodic `authPool` `pruneStaleLoginLockouts()` timer (disabled when `JOB_WORKER=off`, stopped on `SIGTERM`/`SIGINT`). |
| `tests/lockout-routes.test.ts` *(new)* | Login Part 2 (Commit B) | End-to-end HTTP lockout, multi-instance rotation, heartbeat/`leaseLost`, cross-IP clean-user, and cleanup timer tests against `crm_test`. |
| `tests/auth.test.ts` | Login Part 2 (Commit B) | Align existing burst/wrong-password test expectations with L2 5-failure escalation (if needed) without weakening L1 coverage. |
| *(Optional separate PR, requires approval)* `docs/evidence/staging-*-2026-12-01.txt`, `local-verification-2026-12-06.md` | Security cleanup | Redact AWS account ID, live ALB DNS, public operator IPs, raw DB dumps, and local Windows username. |

### 4.2 Existing Functionality to Preserve
- L1 in-memory rate limiters (`ipSprayLimiter`, `loginLimiter`, `challengeLimiter`) in `src/auth/rateLimit.ts`.
- Argon2id hashing/verification + `verifyDummyPassword()` timing equalization in `src/auth/password.ts`.
- Multi-institute login challenge flow (`POST /api/auth/select-institute`), refresh token rotation + reuse revocation (`POST /api/auth/refresh`), logout, RBAC, and dual-pool privilege separation (`app_user` vs `auth_app_user`).
- Migration `009`, `src/auth/lockoutConfig.ts`, and `src/auth/authRepository.ts` (no changes needed).

### 4.3 Security Risks to Watch During Implementation
1. **Account enumeration via lockout status:** Both unknown-email and wrong-password failures MUST call `recordLoginFailure()` identically and return identical `401` / `429` messages (`invalid email or password` / `too many login attempts; please try again later`).
2. **Cookie/session issuance after lost lease:** Must check `if (leaseLost)` strictly **before** calling `clearLoginLockout`, `createLoginChallenge`, `createAuthSession`, `signAccessToken`, or `setRefreshCookie`.
3. **Secret/PII leakage in security logs:** `auth.login.distributed_risk` must log ONLY `emailKeyPrefix` (first 8 hex chars of HMAC), `ipBucket`, and `keyVersion` — never plaintext email, raw IP, full HMAC, or secret keys.
4. **Cross-IP victim DoS:** `distributedRisk = true` must NEVER return `429` for a clean IP bucket.

### 4.4 Ordered Implementation Steps
1. **Step 1 (Hygiene):** Fix `.gitignore` encoding (UTF-8, `work/`), verify with `git check-ignore -v work/test.txt` and `git diff --check`.
2. **Step 2 (Routes):** Integrate L2 progressive lockout, 4s heartbeat (`leaseLost` guard), clear ordering, `finally` release, and structured `auth.login.distributed_risk` logging into `src/auth/routes.ts`.
3. **Step 3 (Bootstrap & Cleanup):** Add startup `getLockoutHmacConfig(process.env)` validation and `authPool` periodic `pruneStaleLoginLockouts()` timer (`JOB_WORKER=off` guard + graceful shutdown) in `src/index.ts`.
4. **Step 4 (Tests):** Add `tests/lockout-routes.test.ts` and verify `tests/auth.test.ts` compatibility.
5. **Step 5 (Full Verification):** Run `npm run test:all`, `npm run test:isolation`, `npm run lint`, `npm run typecheck`, `npm run build`, and `git diff --check` against disposable `crm_test`.

### 4.5 Required Test Cases (`tests/lockout-routes.test.ts`)
1. **Escalation over HTTP:** Failures 1–4 return `401`; failure 5 returns `429` + `Retry-After` (~30s); subsequent blocked attempt returns `429` before Argon2id; unknown email follows identical `401` → `429` escalation (no enumeration).
2. **Multi-instance shared lockout & alternating Phase 1 / Phase 2 rotation:** Two separate `createApp(pool, { authPool, auth: { lockoutConfig } })` instances (`v1/v2` and `v2/v1`) share one lockout counter (5th alternating failure triggers `429`), enforce shared 2-slot cap, and clear both `v1` and `v2` on valid login.
3. **Clear ordering with multi-institute accounts:** Valid password with wrong `requestedInstituteId` still clears `ip_email` lockout (does not penalize credential-verified users).
4. **Heartbeat & `leaseLost` protection:** When lease renewal returns `false` (simulated expiry), route aborts with `503` and sets **no** `Set-Cookie` header or access token.
5. **Cross-IP distributed risk without victim DoS:** 10 failures from attacker subnet trigger structured `auth.login.distributed_risk` event (`emailKeyPrefix` only — no plaintext email/raw IP), while a clean IP user logs in with `200`.
6. **IPv4-mapped IPv6 subnet sharing:** Requests from `::ffff:203.0.113.10` and `203.0.113.20` share the same `/24` lockout bucket.
7. **Graceful `finally` slot release:** Unexpected errors during login still release the slot idempotently.

### 4.6 Acceptance Criteria
- `.gitignore` is valid UTF-8, non-binary in Git, ignores `work/`, and preserves `infra/staging/.terraform.lock.hcl`.
- `POST /api/auth/login` enforces L1 + L2 progressive lockout across multiple Express instances with zero secret/PII leakage.
- `src/index.ts` fails closed on invalid `AUTH_LOCKOUT_HMAC_KEY` and runs singleton-locked cleanup on `authPool` unless `JOB_WORKER=off`.
- `npm run test:all`, `npm run test:isolation`, `npm run lint`, `npm run typecheck`, and `npm run build` all pass with `0` failures on disposable `crm_test`.

### 4.7 Rollback Considerations
- **Application rollback:** Reverting the Commit 3 PR cleanly restores L1-only login behavior without touching migration `009` tables or functions (zero schema rollback or data loss required).
- **HMAC key rotation rollback:** Swapping `AUTH_LOCKOUT_HMAC_KEY` / `AUTH_LOCKOUT_HMAC_KEY_VERSION` back with `SECONDARY` during Phase 2 is completely lossless because migration `009` mirrors identical logical counts to both active versions.
- **Cleanup timer disablement:** Setting `JOB_WORKER=off` disables the periodic cleanup timer immediately without code changes.

---

## 5. Production & Staging Deployment Blocker — Infrastructure Owner Action Required

> **DEPLOYMENT BLOCKED:** Staging and production deployments **MUST remain blocked** until the infrastructure owner provisions and verifies `AUTH_LOCKOUT_HMAC_KEY` in AWS Secrets Manager and wires it into the ECS task definition and CI deploy workflow. Because `src/index.ts` fails closed at startup via `getLockoutHmacConfig(process.env)`, deploying without this secret will cause every ECS container to crash-loop on boot. Never substitute a test key or hardcoded placeholder.

Required infrastructure owner provisioning:
1. **AWS Secrets Manager:**
   - Create secret `${name}/auth-lockout-hmac-key` (e.g., `crm-staging/auth-lockout-hmac-key`) containing a cryptographically random value of **at least 32 bytes** (e.g., 32–64 bytes hex/base64url; must not be a placeholder).
   - Grant the ECS task execution role (`${name}-task-execution`) `secretsmanager:GetSecretValue` on that secret ARN.
2. **ECS Task Definition (`infra/staging/main.tf`):**
   - Add `secrets` entry `{ name = "AUTH_LOCKOUT_HMAC_KEY", valueFrom = <secret_arn> }`.
   - Add `environment` entry `{ name = "AUTH_LOCKOUT_HMAC_KEY_VERSION", value = "1" }`.
   - (For future key rotation: optionally add `AUTH_LOCKOUT_HMAC_KEY_SECONDARY` via Secrets Manager and `AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION` via environment.)
3. **CI Staging Deploy Workflow (`.github/workflows/ci.yml` `deploy-staging`):**
   - Resolve `AUTH_LOCKOUT_HMAC_KEY_ARN` from Secrets Manager, preserve/inject `AUTH_LOCKOUT_HMAC_KEY` in `containerDefinitions[0].secrets` and `AUTH_LOCKOUT_HMAC_KEY_VERSION` in `containerDefinitions[0].environment`, and add a pre-deploy `jq` assertion blocking registration if `AUTH_LOCKOUT_HMAC_KEY` is missing (matching `AUTH_JWT_SECRET`).

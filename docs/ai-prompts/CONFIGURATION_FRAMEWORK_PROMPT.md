# CRM Centralized Configuration Framework — AI Implementation Prompt Packet

Use this prompt to guide an AI engineering agent when consolidating, validating, and testing runtime configuration in the **Institute CRM** repository.

---

## 1. Repository & Architecture Constraints

- **Stack:** Node.js 22+, TypeScript (`strict`, ESM `.js` imports), Express 5 (`src/app.ts`, `src/index.ts`), PostgreSQL 16 (`pg`), AWS SDK v3 (`@aws-sdk/client-s3`, `@aws-sdk/client-secrets-manager`).
- **Do NOT invent a new web framework, do NOT introduce an ORM, and do NOT migrate away from Express.**
- **Existing decentralized config touchpoints (verified against current `src/` and `scripts/`):**
  - `src/auth/authPool.ts` — **Already implements** `getApplicationDatabaseUrl(env)`, `getAuthDatabaseUrl(env)`, and `createAuthPool(env)` (`DATABASE_URL`, `AUTH_DATABASE_URL`, `RDS_CA_CERT_PATH`, production fail-closed validation rejecting missing URLs, invalid percent-encoding, and placeholder `change_me` passwords including percent-encoded variants).
  - `src/index.ts` — Delegates `DATABASE_URL` to `getApplicationDatabaseUrl(process.env)` and `AUTH_DATABASE_URL` to `createAuthPool(process.env)`; reads `RDS_CA_CERT_PATH`, `PORT`, `JOB_WORKER`.
  - `scripts/dev-bootstrap.mjs` — Local-dev-only bootstrap for `npm run dev` (refuses `NODE_ENV=production` and port `55433`; provisions random local `.env` secrets and syncs `auth_app_user` password on `127.0.0.1:55432/postgres`).
  - `src/auth/config.ts` (`AUTH_JWT_SECRET`, `AUTH_JWT_ISSUER`, `AUTH_JWT_AUDIENCE`, `NODE_ENV`)
  - `src/auth/cookies.ts` (`AUTH_ALLOWED_ORIGINS`, `NODE_ENV`)
  - `src/auth/middleware.ts` (`OPS_TOKEN`)
  - `src/messaging/config.ts` (`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_GRAPH_API_VERSION`, `redactSecrets()`)
  - `src/messaging/webhooks/metaWebhook.ts` (`WHATSAPP_WEBHOOK_VERIFY_TOKEN`, `META_APP_SECRET`)
  - `src/punches.ts` (`ATTENDANCE_DEVICE_TOKEN`)
  - `src/attendance.ts` (`DEVICE_TIMEZONE`, default `Asia/Kolkata`)
  - `src/machine-debug.ts` (`MACHINE_DEBUG_LOG`)
  - `src/app.ts` / `src/razorpay.ts` (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_API_BASE`, `NODE_ENV`)
  - `src/storage.ts` / `src/ops-api.ts` (`S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `AWS_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `STORAGE_LIMIT_BYTES`)
  - `src/jobs.ts` / `src/ops-api.ts` (`JOB_MAX_ATTEMPTS`)
  - `tests/helpers/testDatabase.ts` (`TEST_DATABASE_URL`, strict `crm_test` allowlist)

---

## 2. Configuration Architecture Requirements

### A. Centralized Typed Configuration Module (`src/config/`)
- Create a single, immutable, typed configuration loader (`loadAppConfig(env = process.env)`) that parses and validates all runtime environment variables once at startup into domain sub-objects:
  - `env`: `'development' | 'test' | 'production'`
  - `server`: `{ port, trustProxy, jobWorkerEnabled, machineDebugLog, deviceTimezone }`
  - `database`: `{ appUrl, authUrl, rdsCaCertPath }`
  - `auth`: `{ jwtSecret, jwtIssuer, jwtAudience, allowedOrigins, accessTtlSeconds, refreshTtlSeconds, challengeTtlSeconds }`
  - `security`: `{ opsToken, attendanceDeviceToken }`
  - `payments`: `{ razorpayKeyId, razorpayKeySecret, razorpayWebhookSecret, razorpayApiBase }` (optional in local dev; fail-closed per route when unset)
  - `storage`: `{ endpoint, bucket, region, accessKeyId, secretAccessKey, limitBytes }`
  - `messaging`: `{ whatsappAccessToken, whatsappPhoneNumberId, graphApiVersion, metaAppSecret, webhookVerifyToken }`
- **Planned future auth secrets (`[PLANNED — NOT YET IMPLEMENTED IN CODEBASE]`):**
  - `AUTH_LOCKOUT_HMAC_KEY`, `AUTH_LOCKOUT_HMAC_KEY_VERSION`, and optional `AUTH_LOCKOUT_HMAC_KEY_SECONDARY` / `AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION` — required when Login Part 2 (`docs/PROGRESSIVE_LOGIN_LOCKOUT_DESIGN.md`) lands (`>= 32` random bytes, Secrets Manager in staging/prod, never logged; startup fails closed in production if primary key is missing/short or version is invalid; supports three-phase rolling ECS rotation — Phase 1: primary K1 / secondary K2, Phase 2: primary K2 / secondary K1, Phase 3: retire K1 only after `>= 2 hours` and all active lockouts/decay records using K1 are irrelevant — with symmetric rollback by swapping primary and secondary).
  - `AUTH_MFA_ENCRYPTION_KEY` — required when Login Part 4 (TOTP MFA, `docs/ai-prompts/LOGIN_IMPLEMENTATION_PROMPT.md`) lands (`>= 32` random bytes for envelope encryption of TOTP secrets at rest, Secrets Manager in staging/prod, never logged).
  - Do **not** fail current startup when these planned variables are unset until their corresponding features are implemented.
- Keep `loadAppConfig(env)` **pure and dependency-injectable** (accepts an `env` record rather than mutating global `process.env`) and preserve backwards-compatible exports in `src/auth/config.ts`, `src/auth/authPool.ts`, and `src/messaging/config.ts`.

### B. Environment-Specific Behavior (`development` / `test` / `production`)
- **`production`:**
  - Fail closed on startup if any critical variable is missing or malformed: `DATABASE_URL`, `AUTH_DATABASE_URL`, `AUTH_JWT_SECRET` (`>= 32` bytes), `AUTH_ALLOWED_ORIGINS` (non-empty, explicit `https://` origins, no `*` wildcards), `OPS_TOKEN`, `ATTENDANCE_DEVICE_TOKEN`.
  - Disable `/api/attack` demo endpoint (`NODE_ENV === 'test'` only) and require `Secure` cookies.
  - Preserve and extend existing placeholder-password rejection (`src/auth/authPool.ts`): reject `change_me` (plain, mixed case, and percent-encoded variants), `replace_with_*`, `minioadmin-change-this`, and `rzp_live_` when running in test/staging mode.
  - **Require distinct database roles/usernames** (`parsedApp.username !== parsedAuth.username`, e.g., `app_user` vs `auth_app_user`) as well as non-identical connection URLs for `DATABASE_URL` and `AUTH_DATABASE_URL`.
  - **AWS ECS S3 IAM task role support:** Do **not** require static `S3_ACCESS_KEY_ID` or `S3_SECRET_ACCESS_KEY` in production. In AWS ECS, the SDK automatically obtains short-lived credentials from the ECS task IAM role (`aws_iam_role.task`); static S3 keys are optional and intended for local RustFS/MinIO development only.
- **`development`:**
  - Preserve `scripts/dev-bootstrap.mjs` one-command local startup on port `55432` (never touching test port `55433` or staging/production hosts).
  - Allow optional integrations (Razorpay, Meta WhatsApp, S3) to remain unconfigured until exercised, failing closed on those specific routes.
- **`test`:**
  - Never read `DATABASE_URL` inside automated tests; preserve `tests/helpers/testDatabase.ts` (`TEST_DATABASE_URL` allowlist: `127.0.0.1:55433`, `[::1]:55433`, `localhost:5432`, exact database name `crm_test`).
  - Support `JOB_WORKER=off` cleanly so API tests do not race with background workers.

### C. Environment-Variable Validation Rules
- Validate types, formats, and bounds explicitly:
  - URLs (`DATABASE_URL`, `AUTH_DATABASE_URL`, `S3_ENDPOINT`, `RAZORPAY_API_BASE`): valid `postgres://`/`postgresql://` or `http(s)://` URLs with safe percent-decoding of credentials.
  - Integers (`PORT` `1–65535`, `STORAGE_LIMIT_BYTES > 0`, `JOB_MAX_ATTEMPTS` `1–20`).
  - Secrets (`AUTH_JWT_SECRET >= 32` UTF-8 bytes; no leading/trailing whitespace; non-placeholder in production).
  - Origins (`AUTH_ALLOWED_ORIGINS`): comma-separated explicit origins (`scheme://host[:port]`), rejecting paths, query strings, and `*` wildcards.
  - Enumerations & formats (`NODE_ENV`, `WHATSAPP_GRAPH_API_VERSION` matching `/^v\d+\.\d+$/`, `MACHINE_DEBUG_LOG` `'0'`/`'1'`).
- Aggregate all startup validation errors into a single structured `ConfigValidationError` listing **variable names and violated constraints only** — **never** echoing raw values, usernames, passwords, tokens, or connection strings.

### D. Secret Management & Redaction
- Local development uses `.env` (gitignored; template in `.env.example`, bootstrapped safely by `scripts/dev-bootstrap.mjs`). Staging/production injects secrets via AWS Secrets Manager into ECS task environment variables (never committed to Git or baked into Docker images).
- Provide a shared `redactConfigSecrets(text)` helper extending `redactSecrets()` and `sanitizeErrorMessage()` to scrub `postgres(ql)://...`, `Bearer ...`, and any configured secret values before logging.

### E. Database Connection & RDS TLS Configuration
- Configure both `pool` (`app_user`) and `authPool` (`auth_app_user`) through a shared pool-factory helper built on `getApplicationDatabaseUrl()` and `getAuthDatabaseUrl()`.
- When `RDS_CA_CERT_PATH` is set (e.g., `/app/rds-global-bundle.pem` in Docker/ECS):
  - Verify the file exists and is readable at startup (fail fast with a clear non-secret error if missing).
  - Enable `{ ssl: { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true } }` on **both** `pool` and `authPool`.
  - Never allow `rejectUnauthorized: false` in production.

### F. Safe Startup & Graceful Shutdown
- Validate configuration **before** opening database pools, starting the job worker, or calling `app.listen()`.
- On validation failure, log the sanitized error list to `stderr` and exit with status code `1` without leaking secrets.
- On `SIGTERM` / `SIGINT`, stop the job worker, close the HTTP server, and drain both `pool.end()` and `authPool.end()`.

---

## 3. Required Automated Configuration Tests (`tests/config.test.ts`)

Write Vitest unit tests covering:
1. Valid `development`, `test`, and `production` configs parse cleanly (including production with IAM-role S3 and no static `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`).
2. Missing or short (`< 32` bytes) `AUTH_JWT_SECRET` fails closed.
3. Missing `DATABASE_URL` / `AUTH_DATABASE_URL`, identical connection strings, or identical DB usernames/roles (`app_user` === `app_user`) in production fail closed.
4. Production rejects placeholder passwords (`change_me`, `CHANGE_ME`, `change%5Fme`), invalid percent-encoded passwords, wildcard/HTTP `AUTH_ALLOWED_ORIGINS`, and missing `OPS_TOKEN` / `ATTENDANCE_DEVICE_TOKEN`.
5. Invalid `PORT`, negative `STORAGE_LIMIT_BYTES`, invalid `JOB_MAX_ATTEMPTS`, malformed DB URLs, and invalid `WHATSAPP_GRAPH_API_VERSION` fail with clear error messages.
6. Missing/unreadable `RDS_CA_CERT_PATH` fails fast; valid CA file attaches `{ ssl: { ca, rejectUnauthorized: true } }` to both pools.
7. **Secret-leakage assertion:** intentionally pass distinctive canary secrets/usernames/passwords into invalid configs and assert that thrown `Error.message` and formatted logs contain **zero** occurrences of the canary values.
8. **Regression:** `npm run lint`, `npm run typecheck`, `npm run build`, `npm run test:all`, and `npm run test:isolation` all exit `0`.

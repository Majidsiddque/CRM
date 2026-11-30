# CRM Authentication & Authorization Architecture

This document describes the user authentication, session management, RBAC, tenant isolation, and machine/webhook authentication architecture implemented in the CRM backend.

---

## 1. Database Schema (`db/migrations/004_user_authentication.sql`)

Four control-plane tables support authentication:

- **`public.users`**: `id` (UUID PK), normalized lowercase unique `email`, `full_name`, Argon2id `password_hash`, `is_active`, `last_login_at`, timestamps.
- **`public.institute_memberships`**: `id` (UUID PK), `user_id` FK → `users(id)`, `institute_id` FK → `institutes(id)`, `role` (`ADMIN`, `STAFF`, `VIEWER`), `is_active`, `UNIQUE (user_id, institute_id)`.
- **`public.auth_sessions`**: `id` (UUID PK), `user_id`, `institute_id`, `membership_id`, `family_id`, `user_agent`, `ip_address`, `expires_at`, `revoked_at`, `revoked_reason`.
- **`public.auth_refresh_tokens`**: `id` (UUID PK), `session_id`, `family_id`, `token_hash` (SHA-256 hex, `UNIQUE`), `expires_at`, `consumed_at`, `replaced_by_token_id`, `revoked_at`.

**Why auth tables are global while business tables enforce `FORCE ROW LEVEL SECURITY`:**  
Login (`email → user + membership`), JWT verification (`sid → session + user + membership`), and refresh-token rotation (`token_hash → token + session`) execute *before* an authenticated `app.institute_id` exists. Once `requireAuth` validates the session and membership against PostgreSQL, all business queries (`students`, `courses`, `enquiries`, `people`, `payments`, `whatsapp_accounts`, `messages`, `message_status_events`, `inbound_messages`) execute inside `asInstitute(pool, req.auth.instituteId, ...)` under existing `FORCE ROW LEVEL SECURITY`. `app_user` receives `SELECT, INSERT, UPDATE` only (no `DELETE`/`TRUNCATE`).

---

## 2. Password Hashing (`src/auth/password.ts`)

- Algorithm: **Argon2id** (`argon2` package) with `memoryCost = 19456` (19 MiB), `timeCost = 2`, `parallelism = 1`, `hashLength = 32`, unique cryptographic salt per hash.
- Benchmark on local Node.js runtime: ~37 ms hash, ~32 ms verify.
- Length bounds: minimum 12 characters, maximum 128 characters (no silent truncation).
- Unknown-email logins execute `verifyDummyPassword()` against a real Argon2id hash to reduce timing-based account enumeration.
- Password hashes are never returned in API responses or logged.

---

## 3. JWT Access Tokens (`src/auth/jwt.ts`)

- Library: `jose` with an explicit algorithm allowlist (`['HS256']`). Untrusted token headers cannot select `none`, `RS256`, or other algorithms.
- Secret: `AUTH_JWT_SECRET` (minimum 32 bytes; fails closed when missing or short).
- Lifetime: **15 minutes** (`ACCESS_TOKEN_TTL_SECONDS = 900`).
- Claims validated on every request: `iss` (`AUTH_JWT_ISSUER`), `aud` (`AUTH_JWT_AUDIENCE`), `exp`, `iat`, `sub` (user UUID), `sid` (session UUID), `jti` (token UUID).
- No passwords, password hashes, or unnecessary PII are placed in JWT payloads.
- Role and `instituteId` are **never** trusted from JWT claims alone — `requireAuth` checks active session, active user, and active membership in PostgreSQL on every request.

---

## 4. Refresh Tokens, Rotation & Replay Protection (`src/auth/authRepository.ts`, `src/auth/cookies.ts`)

- Refresh tokens use 256 bits of CSPRNG entropy (`crypto.randomBytes(32).toString('base64url')`).
- Only the **SHA-256 hex hash** is stored in `public.auth_refresh_tokens`.
- Lifetime: **7 days** (`REFRESH_TOKEN_TTL_SECONDS = 604800`).
- Delivered via an `HttpOnly`, `SameSite=Lax`, `Path=/api/auth` cookie (`Secure` enabled in `NODE_ENV=production`) — never returned in JSON bodies.
- `/api/auth/refresh` and `/api/auth/logout` validate the browser `Origin` header against the request `Host` or `AUTH_ALLOWED_ORIGINS`.
- **Rotation & Replay Detection:** Every `/api/auth/refresh` atomically marks the old token `consumed_at = now()` and issues a new token in the same `family_id`. Presenting an already-consumed token immediately revokes the entire `family_id` and its `auth_sessions` row, invalidating both future refreshes and any active access JWTs for that session.

---

## 5. Authentication Endpoints (`src/auth/routes.ts`)

| Endpoint | Auth Required | Behavior |
|---|---|---|
| `POST /api/auth/login` | Public (rate-limited) | Validates credentials, creates session + refresh cookie, returns short-lived Bearer access JWT. Generic `401` on invalid credentials, disabled user, or missing membership. |
| `POST /api/auth/refresh` | `HttpOnly` cookie + `Origin` check | Rotates refresh token, detects replay, issues new access JWT. |
| `POST /api/auth/logout` | Cookie / Bearer + `Origin` check | Revokes session & token family, clears refresh cookie (`204`). |
| `GET /api/auth/me` | `requireAuth` | Returns authenticated user profile, `instituteId`, `membershipId`, `role`, `sessionId`. |
| `POST /api/auth/register` | `requireAuth` + `requireRole('ADMIN')` | Provisions a new user (`ADMIN`, `STAFF`, or `VIEWER`) strictly inside the authenticated admin's own institute (ignores any client `institute_id`). |

---

## 6. First-Admin Bootstrap (`scripts/bootstrap-admin.mjs`)

Public self-registration is intentionally disabled. Provision the first `ADMIN` for an institute via environment variables only (never CLI arguments):

```bash
export DATABASE_URL="postgres://..."
export BOOTSTRAP_ADMIN_EMAIL="admin@institute.org"
export BOOTSTRAP_ADMIN_PASSWORD="<strong-random-password-min-12-chars>"
export BOOTSTRAP_ADMIN_INSTITUTE_ID="<institute-uuid>"
node scripts/bootstrap-admin.mjs
unset BOOTSTRAP_ADMIN_PASSWORD
```

Refuses to run if the target institute does not exist or already has an active `ADMIN`.

---

## 7. Route Protection Matrix & Intentional Exceptions

| Route(s) | Protection | Tenant Identity Source |
|---|---|---|
| `GET /api/dashboard`, `GET /api/students`, `GET /api/courses`, `GET /api/enquiries`, `GET /api/people`, `GET /api/payments`, `GET /api/payment-links/:id/status` | `requireAuth` + `ADMIN\|STAFF\|VIEWER` | `req.auth.instituteId` (DB membership) |
| `POST /api/students`, `POST /api/enquiries`, `PATCH /api/enquiries/:id/advance`, `POST /api/payment-links` | `requireAuth` + `ADMIN\|STAFF` | `req.auth.instituteId` (DB membership) |
| `DELETE /api/students/:id`, `POST /api/auth/register` | `requireAuth` + `ADMIN` | `req.auth.instituteId` (DB membership) |
| `POST /api/jobs`, `GET /api/jobs/failed`, `POST /api/jobs/failed/:id/replay`, `POST /api/videos`, `GET /api/videos/:id/play` | `requireOps` (`x-ops-token`, constant-time `timingSafeEqual`) | Global ops surface (separate from user JWTs) |
| `POST /api/razorpay/webhook` | HMAC-SHA256 `X-Razorpay-Signature` (`timingSafeEqual`) | Verified Razorpay payment link `notes.institute_id` |
| `GET/POST /api/webhooks/whatsapp` | Timing-safe `WHATSAPP_WEBHOOK_VERIFY_TOKEN` + HMAC-SHA256 `X-Hub-Signature-256` | Server-side `public.resolve_whatsapp_institute(phone_number_id)` |
| `GET/POST /iclock/cdata`, `GET /iclock/getrequest`, `POST /machine/punches` | `ATTENDANCE_DEVICE_TOKEN` via **`x-device-token` HTTP header ONLY** (constant-time `timingSafeEqual`; `?token=` query params are **rejected** to prevent URL/ALB/proxy log leakage; **fails closed in production** when unset; strips sensitive headers and redacts any accidental `?token=` before storing `raw_punches`) | Device serial (global intake table) |
| `POST /api/attack` | Registered **only** when `NODE_ENV === 'test'` | Test isolation harness only |
| `GET /health`, `GET /`, `GET /pay` | Public | ALB healthcheck & static shell |

---

## 8. AWS Secrets Manager / Terraform Configuration

- Generate a strong random secret:
  `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
- Store it in AWS Secrets Manager (or SSM Parameter Store), set `auth_jwt_secret_arn` (and optional `auth_jwt_secret_kms_key_arn`, `auth_jwt_issuer`, `auth_jwt_audience`) in `infra/staging/terraform.tfvars`, and run `terraform apply` (with `-replace='aws_ecs_task_definition.backend'` if `backend` already exists).
- Only `aws_iam_role.task_execution` (backend execution role) receives `secretsmanager:GetSecretValue` / `ssm:GetParameters` (and optional `kms:Decrypt`) on `auth_jwt_secret_arn`. Neither `migrate_task_execution` nor `github_deploy` can read `AUTH_JWT_SECRET`.
- `.github/workflows/ci.yml` fails closed before deploying if `AUTH_JWT_SECRET` is missing from `${NAME}-backend`.

---

## 9. Attendance Device Authentication Contract

Physical attendance devices and punch forwarders authenticate to `/iclock/cdata`, `/iclock/getrequest`, and `/machine/punches` using:

- **Header:** `x-device-token: <ATTENDANCE_DEVICE_TOKEN>`
- **Comparison:** Constant-time (`crypto.timingSafeEqual` over SHA-256 digests).
- **Query-string tokens (`?token=`):** Rejected (`401 UNAUTHORIZED`) so device credentials never appear in ALB, reverse-proxy, or application access logs. As defense-in-depth, `sanitizeUrlForStorage()` still redacts any `token` query parameter before persisting `raw_punches.url`, and `sanitizeHeadersForStorage()` strips `x-device-token`, `authorization`, `cookie`, and `x-ops-token` before persisting `raw_punches.headers`.
- **Production fail-closed:** When `NODE_ENV=production` and `ATTENDANCE_DEVICE_TOKEN` is unset, device routes return `503 DEVICE_AUTH_NOT_CONFIGURED`.

---

## 10. Known Limitations & Production Readiness Checklist

- **Frontend authentication:** `public/auth-client.js`, `public/crm.html`, and `public/pay.html` keep the short-lived access JWT strictly in JS closure memory and rely on the `HttpOnly` refresh cookie (`credentials: 'include'`). Public customer checkout continues on Razorpay's hosted `short_url` and `POST /api/razorpay/webhook` (HMAC-verified) without requiring CRM login.
- **HTTPS & `Secure` cookies:** `setRefreshCookie` sets `Secure` when `NODE_ENV=production`, and `src/app.ts` enables `app.set('trust proxy', 1)` for the single AWS ALB hop so `req.ip` (for login rate limiting) and `req.secure` reflect real client traffic. `infra/staging/main.tf` configures an HTTPS:443 ALB listener (`ELBSecurityPolicy-TLS13-1-2-2021-06`, ACM cert), an HTTP:80 -> HTTPS:443 `301` redirect, `NODE_ENV=production`, and explicit non-wildcard `AUTH_ALLOWED_ORIGINS`.
- **Multi-replica rate limiting:** Login rate limiting (`src/auth/rateLimit.ts`) uses an in-memory sliding window per ECS task. When scaling `desired_count > 1`, back rate limiting with Redis/ElastiCache or AWS WAF rate-based rules.
- **JWT secret rotation:** `AUTH_JWT_SECRET` currently supports a single active symmetric key; rotating it immediately invalidates active 15-minute access JWTs (clients automatically recover via their DB-backed refresh cookie, or dual-key `kid` overlap can be added if zero-interruption rotation is needed).
- **Global auth tables & 3-role isolation (`db/migrations/005_auth_security_definer.sql`, `db/migrations/006_auth_runtime_role_and_db_authz.sql`):**
  - `app_user` (`DATABASE_URL`): CRM business runtime role only. Has **zero** direct table access on auth tables and **zero** `EXECUTE` privileges on any `auth_*` function.
  - `auth_executor`: `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS` owner of the 6 `SECURITY DEFINER` (`SET search_path = pg_catalog, pg_temp`) functions. Never granted to `app_user` or `auth_app_user`.
  - `auth_app_user` (`AUTH_DATABASE_URL`): Dedicated login runtime role for the authentication pool. Has **zero** direct access to auth tables, **zero** access to business tables, and `EXECUTE` only on the 6 approved `auth_*` functions.
  - `auth_create_institute_user(p_actor_session_id, p_actor_user_id, ...)` verifies the actor's active session, active user, and active `ADMIN` membership inside PostgreSQL and derives the target `institute_id` solely from the verified actor membership.
  - Multi-institute login (`db/migrations/007_auth_login_challenges.sql`): `POST /api/auth/login` verifies the Argon2id password first; for multi-institute users it issues a single-use, 5-minute CSPRNG challenge (stored only as a SHA-256 hash in `public.auth_login_challenges`, bound to `user_id` and `allowed_institute_ids`) and returns `{ requiresInstituteSelection: true, challenge, expiresIn, memberships: [{ instituteId, instituteName, role }] }` without creating a session or cookie. `POST /api/auth/select-institute` atomically consumes the challenge under `SELECT ... FOR UPDATE`, invalidates unused challenges for that user, verifies the active membership, and creates the session. The frontend never retains passwords after step 1.
- **Per-device credentials:** Physical attendance devices currently share `ATTENDANCE_DEVICE_TOKEN`; per-device tokens and device-to-institute mapping can be added in a future phase.

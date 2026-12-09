# MASTER AUDIT REPORT — LOGIN PART 3 (Invitations, Password Reset & Session Management)

**Repository:** `Majidsiddque/CRM`
**Branch:** `feature/auth-invitations-password-reset-sessions` (HEAD `888632f`)
**Audit Date:** 2026-12-09
**Mode:** Read-only architecture audit & implementation roadmap (zero application code, SQL migrations, or Git state modified; `security-review-share/` left untouched).

---

## 1. Executive Summary

| Login Part 3 Area | Status | Summary |
| --- | --- | --- |
| **Part 1 (Argon2id + Sign-in + Multi-Institute Challenge)** | **COMPLETE** | Merged in `main`; preserve unchanged. |
| **Part 2 (Refresh Rotation + Reuse Detection + Progressive Lockout)** | **COMPLETE** | Merged in PR #10 (`888632f`); preserve unchanged. |
| **Part 3A — Invitation Links** | **NOT STARTED** | No `auth_invitations` table, DB functions, routes, or tests exist. Only direct admin provisioning (`POST /api/auth/register`) exists. |
| **Part 3B — Password Reset** | **NOT STARTED** | No `auth_password_resets` table, DB functions, routes, delivery adapter, or tests exist. |
| **Part 3C — Session Management** | **PARTIALLY COMPLETE** | `public.auth_sessions` already stores full session metadata (`user_agent`, `ip_address`, `created_at`, `last_seen_at`, `expires_at`, `revoked_at`, `revoked_reason`) and `POST /api/auth/logout` revokes the current session, **but** listing active sessions, revoking an individual session by ID with owner verification, and revoking other devices do not exist. |

**Key Architectural Finding:** Login Part 3 can be built cleanly on top of the existing dual-pool (`app_user` / `auth_app_user`) + `auth_executor` `SECURITY DEFINER` control-plane architecture with **one new numbered migration (`010`)**, zero duplicate password hashing, zero changes to `004`–`009`, and no new table required for Session Management.

---

## 2. Repository Snapshot

- **Current Branch:** `feature/auth-invitations-password-reset-sessions`
- **HEAD Commit:** `888632f` (`Merge pull request #10 from Majidsiddque/feature/progressive-login-lockout-integration`)
- **Recent Commits:**
  - `888632f` — Merge PR #10 (progressive login lockout integration)
  - `0596e06` — `feat(auth): complete progressive login lockout`
  - `6f4ba29` — Merge PR #9 (`fix: normalize gitignore encoding`)
  - `df7cb90` — `Fix isolation test for machine routes, align job attempts default, add evidence (#7)`
- **Working Tree:** Clean tracked tree (0 staged, 0 unstaged); untracked `security-review-share/` preserved untouched.
- **Verified `src/auth/` Modules:** `authPool.ts`, `authRepository.ts`, `config.ts`, `cookies.ts`, `jwt.ts`, `lockoutCleanup.ts`, `lockoutConfig.ts`, `middleware.ts`, `password.ts`, `rateLimit.ts`, `routes.ts`.
- **Verified Auth Migrations:** `004_user_authentication.sql`, `005_auth_security_definer.sql`, `006_auth_runtime_role_and_db_authz.sql`, `007_auth_login_challenges.sql`, `008_auth_login_challenge_hardening.sql`, `009_auth_progressive_login_lockout.sql`.
- **CI / Test Commands:** `package.json` defines `test:all` (`vitest run`), `test:isolation` (`isolation.test.ts`, `experiment-isolation.test.ts`, `tenant-guard.test.ts`), `lint`, `typecheck`, `build`. `.github/workflows/ci.yml` executes all of these automatically on PRs and pushes to `main` against an ephemeral PostgreSQL 16 `crm_test` service.

---

## 3. Existing Authentication Architecture (Preserve Unchanged)

- **Dual-Pool Privilege Separation:**
  - `DATABASE_URL` (`app_user`, `src/auth/authPool.ts:47-61`): business queries only inside `asInstitute()` (`FORCE RLS`). Zero direct auth table access and zero `EXECUTE` on `auth_*` functions.
  - `AUTH_DATABASE_URL` (`auth_app_user`, `src/auth/authPool.ts:69-90`): zero direct table privileges on any auth or business table; executes **only** approved `auth_*` `SECURITY DEFINER` functions owned by `NOLOGIN` role `auth_executor` with pinned `SET search_path = pg_catalog, pg_temp`.
- **Password Policy & Hashing ([src/auth/password.ts](file:///c:/computer%20science/DeepshiTech/CRM/src/auth/password.ts#L3-L84)):** Argon2id (`memoryCost: 19456`, `timeCost: 2`, `parallelism: 1`, `hashLength: 32`), `12..128` chars (`validatePasswordInput`), `hashPassword()`, `verifyPassword()`, `verifyDummyPassword()`. **Reuse directly for invitation acceptance and password reset.**
- **Access Tokens & Cookies ([src/auth/jwt.ts](file:///c:/computer%20science/DeepshiTech/CRM/src/auth/jwt.ts#L32-L90), [src/auth/cookies.ts](file:///c:/computer%20science/DeepshiTech/CRM/src/auth/cookies.ts#L50-L139)):** 15m HS256 JWT (`sub`, `sid`, `jti`, `iss`, `aud`), 7d `HttpOnly`/`SameSite=Lax`/`Secure` (prod) cookie at `Path=/api/auth`, CSRF `Origin`/`Referer`/`Sec-Fetch-Site` check (`isAllowedOrigin`).
- **Session & Refresh Token Model (`004`–`006`, [src/auth/authRepository.ts](file:///c:/computer%20science/DeepshiTech/CRM/src/auth/authRepository.ts#L92-L246)):**
  - `requireAuth` ([src/auth/middleware.ts](file:///c:/computer%20science/DeepshiTech/CRM/src/auth/middleware.ts#L57-L92)) verifies JWT signature + live DB session/user/membership via `auth_validate_active_session` on every request.
  - `auth_rotate_refresh_token` (`005:215-329`) uses `FOR UPDATE OF t, s` and revokes the entire `family_id` on token replay.
  - `auth_revoke_session` (`005:337-376`) revokes one session + its `family_id` refresh tokens (no actor ownership check — safe only for self-logout).
- **Progressive Lockout (`009`, `lockoutConfig.ts`, `lockoutCleanup.ts`, `routes.ts:105-322`, `index.ts:20-50`):** Mirrored dual-key HMAC lockout, 4s heartbeat + `leaseLost` guard, singleton-locked cleanup (`804213`).
- **Existing Routes (`src/auth/routes.ts`):** `POST /api/auth/login`, `POST /api/auth/select-institute`, `POST /api/auth/refresh`, `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/register` (`ADMIN` only, DB-verified via `auth_create_institute_user`).

---

## 4. Invitation Functionality Audit (Part 3A)

- **Status:** **NOT STARTED**
- **Existing Evidence:** Only `POST /api/auth/register` ([src/auth/routes.ts](file:///c:/computer%20science/DeepshiTech/CRM/src/auth/routes.ts#L330-L391)) exists, which requires an `ADMIN` to choose and submit the new user's password directly. No invitation table, token generation, or acceptance flow exists.
- **Required Design:**
  - **Authorization:** Only active `ADMIN` users (verified in both middleware `requireRole('ADMIN')` AND inside PostgreSQL via `p_actor_session_id` + `p_actor_user_id`, mirroring `auth_create_institute_user` in `006`) may create invitations for their own verified `institute_id`. Users cannot invite themselves into unauthorized roles or foreign institutes.
  - **Token Security:** Generate 256-bit CSPRNG token (`generateRefreshToken()`), store **only** 64-char hex SHA-256 hash (`hashRefreshToken()`), enforce **24-hour maximum TTL** via PostgreSQL `CHECK` constraint (`revoked_at IS NOT NULL OR (expires_at > created_at AND expires_at <= created_at + INTERVAL '24 hours')`) and DB `now()` time.
  - **Single-Use & Concurrency:** `auth_accept_invitation()` locks the invitation row with **`FOR UPDATE`**, rejects `consumed_at IS NOT NULL`, `revoked_at IS NOT NULL`, or `expires_at <= now()`, marks `consumed_at = now()`, revokes any other pending invitations for `(institute_id, email)`, and atomically creates/activates the user + `institute_memberships` row (using `ON CONFLICT (user_id, institute_id)` safety so concurrent consumption can never create duplicate memberships or reuse a token).
  - **Existing-User Policy (APPROVED — Decision 1):**
    - An existing user must **never** have their password overwritten through an unauthenticated invitation acceptance flow.
    - **New users:** Unauthenticated `POST /api/auth/invitations/accept` creates the `public.users` account (setting initial Argon2id password via `validatePasswordInput` + `hashPassword`) and creates the `institute_memberships` row atomically. If the invited email already exists in `public.users`, unauthenticated `/accept` **rejects** (`409`) without altering the existing password or consuming the token.
    - **Existing users:** Authenticated `POST /api/auth/invitations/accept-existing` (`requireAuth`) requires the user to authenticate with their existing account first. Inside PostgreSQL (`auth_accept_invitation_existing`), the DB verifies the active actor session, verifies that the authenticated user's normalized email **matches** the invitation's normalized email, preserves their existing password hash and existing memberships, locks the invitation `FOR UPDATE`, marks it consumed atomically, and creates/activates the new institute membership (`ON CONFLICT (user_id, institute_id)`).
    - `POST /api/auth/invitations/validate` (gated by a valid 256-bit invitation token) returns `existingAccount: boolean` so the UI knows whether to show initial password setup or prompt sign-in for authenticated acceptance.
  - **Delivery Channel (No Email Provider Configured):** The repository has **no** email service (no SES/SMTP/SendGrid). `POST /api/auth/invitations` should return the raw invitation token/path **once** to the creating `ADMIN` (never stored in DB or returned again) and optionally support an injectable `InvitationDelivery` hook for future email/WhatsApp delivery.

---

## 5. Password Reset Functionality Audit (Part 3B)

- **Status:** **NOT STARTED**
- **Existing Evidence:** Zero password reset tables, functions, routes, or tests exist in `src/auth/` or `db/migrations/`.
- **Required Design:**
  - **Token Security:** 256-bit CSPRNG token, SHA-256 hash stored in `public.auth_password_resets`, **24-hour maximum TTL** enforced by DB `CHECK` constraint and DB `now()`.
  - **Account Enumeration Protection:** `POST /api/auth/password-reset/request` must **always** return `202 Accepted` with an identical generic body (`{ message: 'if an account exists for that email, a password reset link has been issued' }`), perform dummy work / uniform timing when email is unknown, and **NEVER return the raw reset token in the HTTP response**.
  - **Rate Limiting:** Apply dedicated per-IP and per-(IP, email) rate limiters on both `/password-reset/request` and `/password-reset/confirm`.
  - **Single-Use, Concurrency & Session Revocation:** `auth_consume_password_reset()` locks the reset row with **`FOR UPDATE`**, verifies `consumed_at IS NULL`, `revoked_at IS NULL`, `expires_at > now()`, and `users.is_active = true`, then in **one atomic transaction**:
    1. Marks `consumed_at = now()` on the reset token and revokes any other unused reset tokens for `user_id`.
    2. Updates `users.password_hash = p_new_password_hash` (validated by `validatePasswordInput` + hashed by `hashPassword` in `src/auth/password.ts`) and `updated_at = now()`.
    3. **Revokes ALL active `auth_sessions` and ALL `auth_refresh_tokens`** for `user_id` (`revoked_reason = 'password_reset'`).
  - **Delivery Channel Blocker:** Because no email provider exists in the repo, password reset delivery must use an injectable `PasswordResetDelivery` interface (unit/integration-tested with a fake delivery adapter; production email provider integration is a separate external dependency).
  - **Audit Logging:** Emit structured JSON security events (`auth.password_reset.requested`, `auth.password_reset.completed`) containing only non-sensitive IDs/timestamps — never plaintext email, raw token, or password.

---

## 6. Session Management Audit (Part 3C)

- **Status:** **PARTIALLY COMPLETE**
- **Existing Reusable Code:**
  - `public.auth_sessions` (`004_user_authentication.sql:56-69`) already persists `id`, `user_id`, `institute_id`, `membership_id`, `family_id`, `user_agent`, `ip_address`, `created_at`, `last_seen_at`, `expires_at`, `revoked_at`, `revoked_reason`.
  - `POST /api/auth/logout` (`src/auth/routes.ts:285-313`) + `auth_revoke_session` (`005:337-376`) already handle self-logout.
  - `auth_rotate_refresh_token` (`005:289-292`) and `auth_validate_active_session` (`005`) already reject any session with `revoked_at IS NOT NULL` or `expires_at <= now()`.
- **What Is Missing (Do NOT Reuse `auth_revoke_session` Directly for `:id` Routes):**
  - `auth_revoke_session` does **not** verify that `p_session_id` belongs to the authenticated actor (`user_id`), so calling it with a caller-supplied `:sessionId` would create an IDOR vulnerability!
  - Need three new actor-verified `SECURITY DEFINER` functions (no new table needed):
    1. `auth_list_user_sessions(p_actor_session_id, p_actor_user_id)` — lists active, non-expired sessions for the actor's `(user_id, institute_id)` with `is_current = (id = p_actor_session_id)`, `user_agent`, privacy-safe IP representation (or masked `/24` / `/48`), `created_at`, `last_seen_at`, `expires_at`. Never returns `family_id`, `token_hash`, or `password_hash`.
    2. `auth_revoke_user_session(p_actor_session_id, p_actor_user_id, p_target_session_id, p_reason)` — verifies actor session, updates `WHERE id = p_target_session_id AND user_id = p_actor_user_id AND institute_id = v_actor.institute_id`, atomically revokes all refresh tokens in that session's `family_id`, and returns `revoked BOOLEAN` (404/false for foreign user or foreign institute).
    3. `auth_revoke_other_sessions(p_actor_session_id, p_actor_user_id, p_reason)` — **(APPROVED — Decision 2: account-wide across ALL institutes for `user_id`)** verifies the actor's active session, keeps `p_actor_session_id` active, atomically revokes **all** other active sessions where `user_id = p_actor_user_id AND id <> p_actor_session_id AND revoked_at IS NULL` across all institutes, atomically revokes all associated `auth_refresh_tokens` for those revoked families, enforces strict `user_id` ownership (cannot touch another user's sessions), preserves institute-level data isolation, and returns `revoked_count INTEGER`.

---

## 7. Database Architecture Recommendations

- **Security Model:** Follow the established auth control-plane model (`004`–`009`):
  - `auth_invitations` and `auth_password_resets` must be queried by `token_hash` before any authenticated `app.institute_id` exists, so they use **control-plane table revocation** (`REVOKE ALL` from `PUBLIC, app_user, auth_app_user`; DML only to `auth_executor`) + `SECURITY DEFINER` functions owned by `auth_executor` with pinned `SET search_path = pg_catalog, pg_temp` and RDS preamble `EXECUTE format('GRANT auth_executor TO %I', current_user)`.
  - Business tables retain `FORCE ROW LEVEL SECURITY` unchanged; add `auth_invitations` and `auth_password_resets` to `AUTH_TABLES` in `tests/tenant-guard.test.ts` and `authTables` in `tests/auth.test.ts`.
- **Tables & Indexes (Proposed Migration `010`):**
  1. `public.auth_invitations`: `id UUID PK`, `institute_id UUID NOT NULL REFERENCES institutes(id)`, `invited_by_user_id UUID NOT NULL REFERENCES users(id)`, `email VARCHAR(255) NOT NULL` (normalized `CHECK`), `role VARCHAR(20) NOT NULL CHECK (role IN ('ADMIN','STAFF','VIEWER'))`, `token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$')`, `created_at`, `expires_at`, `consumed_at`, `consumed_by_user_id UUID REFERENCES users(id)`, `revoked_at`, `CHECK (revoked_at IS NOT NULL OR (expires_at > created_at AND expires_at <= created_at + INTERVAL '24 hours'))`. Indexes on `(institute_id, email) WHERE consumed_at IS NULL AND revoked_at IS NULL` and `(expires_at)`.
  2. `public.auth_password_resets`: `id UUID PK`, `user_id UUID NOT NULL REFERENCES users(id)`, `token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$')`, `requested_ip VARCHAR(64)`, `created_at`, `expires_at`, `consumed_at`, `revoked_at`, `CHECK (revoked_at IS NOT NULL OR (expires_at > created_at AND expires_at <= created_at + INTERVAL '24 hours'))`. Indexes on `(user_id) WHERE consumed_at IS NULL AND revoked_at IS NULL` and `(expires_at)`.
  3. `public.auth_sessions` (existing table): add partial index `idx_auth_sessions_user_institute_active ON public.auth_sessions (user_id, institute_id, created_at DESC) WHERE revoked_at IS NULL`.

---

## 8. Proposed API Endpoint Design

| Method & Route | Auth / Role | Request Body | Response | Key Security & Error Rules |
| --- | --- | --- | --- | --- |
| `POST /api/auth/invitations` | `requireAuth` + `requireRole('ADMIN')` | `{ email, role }` (`ADMIN`/`STAFF`/`VIEWER`) | `201 { id, email, role, instituteId, expiresAt, inviteToken }` *(raw token returned once)* | DB verifies active `ADMIN` actor & derives `institute_id`; rejects invalid email/role (`400`) or already-active member (`409`). |
| `POST /api/auth/invitations/validate` | Public (rate-limited) | `{ token }` *(POST body only — never query string)* | `200 { valid: true, email, role, instituteName, expiresAt, existingAccount }` or `401` | Rate-limited; never put raw token in URL query string; rejects expired/consumed/revoked/unknown with generic `401`. |
| `POST /api/auth/invitations/accept` | Public (rate-limited, **new users only**) | `{ token, fullName, password }` | `201 { user: { id, email, fullName, instituteId, role } }` | Validates password (`validatePasswordInput`), hashes with `hashPassword` (Argon2id), atomic `FOR UPDATE` consumption; rejects existing email with `409` (never overwrites existing password, does not consume token); `400` weak password, `401` invalid/expired/reused token. |
| `POST /api/auth/invitations/accept-existing` | `requireAuth` (**existing users**) | `{ token }` | `200 { membership: { id, userId, instituteId, role } }` | DB verifies active actor session and `actor.email === invitation.email`; preserves existing password and memberships; atomic `FOR UPDATE` single-use consumption; `403` email mismatch, `401` invalid/expired/reused token, `409` already active member. |
| `POST /api/auth/password-reset/request` | Public (rate-limited) | `{ email }` | `202 { message: "if an account exists for that email, a password reset link has been issued" }` | **Never returns raw token**; anti-enumeration constant response; delivers token via injectable delivery adapter only. |
| `POST /api/auth/password-reset/confirm` | Public (rate-limited) | `{ token, newPassword }` | `200 { reset: true }` | Validates & hashes with Argon2id; atomic `FOR UPDATE` consumption + revokes **all** sessions & refresh token families; `400` weak password, `401` invalid/expired/reused token. |
| `GET /api/auth/sessions` | `requireAuth` (any active role) | None | `200 { sessions: [{ id, userAgent, ipAddress, createdAt, lastSeenAt, expiresAt, isCurrent }] }` | Scoped strictly to verified actor `(userId, instituteId)`; active & unexpired only; zero tokens/hashes/family IDs. |
| `DELETE /api/auth/sessions/:sessionId` | `requireAuth` (any active role) | None (`:sessionId` UUID) | `204` (clears refresh cookie if `sessionId === req.auth.sessionId`) | DB verifies `user_id` + `institute_id` ownership; `400` bad UUID, `404` unknown/foreign session; atomically revokes refresh token family. |
| `POST /api/auth/sessions/revoke-others` | `requireAuth` (any active role) + `isAllowedOrigin` | None | `200 { revokedCount }` | **Account-wide across all institutes for `user_id`:** keeps `req.auth.sessionId` active, atomically revokes all other active sessions + refresh token families for `req.auth.userId`; strict owner check prevents touching any other user's sessions. |

---

## 9. Security Risk Assessment

| Severity | Risk | Mitigation |
| --- | --- | --- |
| **CRITICAL** | **Password reset token leakage in HTTP response or URL query logs** | Never return reset tokens in HTTP responses; accept tokens only in `POST` JSON bodies (never `?token=` query params); redact in logs. |
| **CRITICAL** | **Cross-user session revocation (IDOR)** if reusing `auth_revoke_session` | Create `auth_revoke_user_session` enforcing `user_id = p_actor_user_id AND institute_id = v_actor.institute_id` inside PostgreSQL. |
| **HIGH** | **Concurrent token replay (invitation or reset)** | Lock token row with `FOR UPDATE` in `auth_accept_invitation` and `auth_consume_password_reset`; mark `consumed_at = now()` atomically in the same transaction. |
| **HIGH** | **Stale sessions surviving password reset** | Revoke ALL `auth_sessions` and ALL `auth_refresh_tokens` for `user_id` inside `auth_consume_password_reset()` in the same transaction as the password update. |
| **HIGH** | **Unauthorized role/institute escalation via invitations** | Derive `institute_id` strictly from verified `ADMIN` actor session inside PostgreSQL (`auth_create_invitation`), never from request body. |
| **MEDIUM** | **Account enumeration on `/password-reset/request`** | Always return `202` with identical message; equalize timing on unknown email; apply strict per-IP and per-email rate limits. |
| **MEDIUM** | **Existing user password overwrite on multi-institute invite** | **Resolved (Decision 1):** Unauthenticated `/invitations/accept` rejects existing emails (`409`) without altering password or consuming token; existing users must authenticate and use `/invitations/accept-existing` with DB-verified email match. |
| **LOW** | **Stale expired token accumulation** | Include bounded cleanup for expired `auth_invitations` and `auth_password_resets` (or extend `auth_prune_stale_login_lockouts` / add dedicated cleanup function). |

---

## 10. Required Implementation Files (Proposed)

- **Create:**
  - `db/migrations/010_auth_invitations_resets_sessions.sql`
  - `tests/auth-part3-db.test.ts` *(DB invariants, concurrency `FOR UPDATE`, role isolation)*
  - `tests/auth-part3-routes.test.ts` *(HTTP integration, anti-enumeration, session revocation, refresh rejection)*
- **Modify:**
  - `src/auth/config.ts` — add `INVITATION_TTL_SECONDS = 24 * 60 * 60` and `PASSWORD_RESET_TTL_SECONDS = 24 * 60 * 60`.
  - `src/auth/authRepository.ts` — add typed wrappers (`createInvitation`, `validateInvitation`, `acceptInvitation`, `createPasswordReset`, `consumePasswordReset`, `listUserSessions`, `revokeUserSession`, `revokeOtherSessions`).
  - `src/auth/routes.ts` — mount the Part 3 routes with rate limiters, injectable `PasswordResetDelivery`, and structured security logs.
  - `tests/auth.test.ts` — add `public.auth_invitations` and `public.auth_password_resets` to `authTables` and new functions to `approvedFunctions`.
  - `tests/tenant-guard.test.ts` — add `auth_invitations` and `auth_password_resets` to `AUTH_TABLES`, and new public endpoints (`/invitations/validate`, `/invitations/accept`, `/password-reset/request`, `/password-reset/confirm`) to `PUBLIC_ROUTES` with documented reasons.
  - `tests/migrations-runner.test.ts` — update expected migration list to `001`–`010` (`total: 10`).

---

## 11. Required Migration Design (`010_auth_invitations_resets_sessions.sql`)

- **Preamble:** `EXECUTE format('GRANT auth_executor TO %I', current_user);` (RDS compatibility).
- **Tables:** `public.auth_invitations`, `public.auth_password_resets` + `idx_auth_sessions_user_institute_active`.
- **Table Privileges:** `REVOKE ALL` from `PUBLIC, app_user, auth_app_user`; `GRANT SELECT, INSERT, UPDATE` to `auth_executor`.
- **9 `SECURITY DEFINER` Functions (owned by `auth_executor`, `SET search_path = pg_catalog, pg_temp`, `EXECUTE` granted ONLY to `auth_app_user`):**
  1. `auth_create_invitation(p_actor_session_id, p_actor_user_id, p_email, p_role, p_token_hash, p_expires_at)`
  2. `auth_validate_invitation(p_token_hash)`
  3. `auth_accept_invitation_new_user(p_token_hash, p_full_name, p_password_hash)` *(rejects if email already exists; never overwrites existing password)*
  4. `auth_accept_invitation_existing_user(p_actor_session_id, p_actor_user_id, p_token_hash)` *(verifies active actor session + `actor.email = invitation.email`; preserves existing password & memberships)*
  5. `auth_create_password_reset(p_email, p_token_hash, p_expires_at, p_ip_address)`
  6. `auth_consume_password_reset(p_token_hash, p_new_password_hash)`
  7. `auth_list_user_sessions(p_actor_session_id, p_actor_user_id)`
  8. `auth_revoke_user_session(p_actor_session_id, p_actor_user_id, p_target_session_id, p_reason)`
  9. `auth_revoke_other_sessions(p_actor_session_id, p_actor_user_id, p_reason)` *(account-wide across all institutes for `p_actor_user_id`, keeping `p_actor_session_id` active)*

---

## 12. Detailed Test Plan (Disposable PostgreSQL 16 `crm_test` Only)

- **Invitation Tests:** valid create + validate + accept → login works; expired (>24h) rejected; reused token rejected; invalid token rejected; unauthorized issuer (`STAFF`/`VIEWER`) rejected (`403`); DB enforces actor's `institute_id` (wrong institute impossible); two concurrent `Promise.all` accept calls on the same token produce exactly 1 success and 1 `401` with zero duplicate memberships.
- **Password Reset Tests:** request returns `202` identically for known and unknown emails (no token in response); valid confirm updates Argon2id hash, allows login with new password, rejects old password, revokes all prior access tokens (`401` on `/api/auth/me`) and refresh tokens (`401` on `/api/auth/refresh`); expired/reused/invalid tokens rejected (`401`); weak password rejected (`400`) without consuming token; two concurrent confirm calls produce exactly 1 success and 1 `401`.
- **Session Tests:** `GET /api/auth/sessions` lists only own active unexpired sessions with accurate `isCurrent` and zero secrets/hashes; `DELETE /api/auth/sessions/:id` revokes target session + invalidates its refresh token (subsequent refresh fails `401`); revoking another user's or another institute's session returns `404` and leaves target active; `POST /api/auth/sessions/revoke-others` revokes all other sessions while keeping current session active; expired sessions excluded from active list.
- **Tenant Isolation & Privileges:** `tests/tenant-guard.test.ts` + `tests/auth.test.ts` verify `app_user` and `auth_app_user` have zero direct DML on `auth_invitations` and `auth_password_resets`, `app_user` has zero `EXECUTE` on all `auth_*` functions, and cross-institute isolation passes `npm run test:isolation`.

---

## 13. Phased Implementation Roadmap (Phases 3.1 – 3.6)

- **Phase 3.1 — Invitation Database & Creation API:**
  - *Objective:* Add `010` invitation schema/functions + `POST /api/auth/invitations`.
  - *Reusable code:* `hashRefreshToken`, `generateRefreshToken`, `requireAuth`, `requireRole`, `006` actor-verification pattern.
  - *Files:* `db/migrations/010_auth_invitations_resets_sessions.sql`, `src/auth/config.ts`, `src/auth/authRepository.ts`, `src/auth/routes.ts`.
  - *Acceptance & Tests:* `ADMIN` creates 24h hashed invite for own institute; `STAFF`/`VIEWER` get `403`; raw token never stored in DB.
- **Phase 3.2 — Invitation Validation & Acceptance:**
  - *Objective:* Add `POST /api/auth/invitations/validate` and `POST /api/auth/invitations/accept`.
  - *Reusable code:* `validatePasswordInput`, `hashPassword` (`src/auth/password.ts`), `createRateLimiter`.
  - *Dependencies:* Phase 3.1 + decision on existing-user invitation policy.
  - *Acceptance & Tests:* Single-use `FOR UPDATE` acceptance creates user+membership; expired/reused/concurrent attempts rejected.
- **Phase 3.3 — Password Reset Database & Request API:**
  - *Objective:* Add `auth_password_resets` + `auth_create_password_reset` + `POST /api/auth/password-reset/request` with injectable delivery adapter.
  - *Reusable code:* `generateRefreshToken`, `hashRefreshToken`, `createRateLimiter`.
  - *Dependencies:* Phase 3.1 migration base.
  - *Acceptance & Tests:* Always `202`, never leaks token or account existence, rate-limited, stores hash only with 24h DB `CHECK`.
- **Phase 3.4 — Password Reset Completion & Session Invalidation:**
  - *Objective:* Add `auth_consume_password_reset` + `POST /api/auth/password-reset/confirm`.
  - *Reusable code:* `validatePasswordInput`, `hashPassword` (`src/auth/password.ts`).
  - *Dependencies:* Phase 3.3.
  - *Acceptance & Tests:* Atomic password update + full revocation of all user sessions & refresh token families; concurrent replay blocked.
- **Phase 3.5 — Active Session Listing & Revocation:**
  - *Objective:* Add `auth_list_user_sessions`, `auth_revoke_user_session`, `auth_revoke_other_sessions` + `GET /api/auth/sessions`, `DELETE /api/auth/sessions/:sessionId`, `POST /api/auth/sessions/revoke-others`.
  - *Reusable code:* `public.auth_sessions`, `requireAuth`, `clearRefreshCookie`, `isAllowedOrigin`.
  - *Dependencies:* Phase 3.1 migration base.
  - *Acceptance & Tests:* Strict owner+institute scoping, atomic refresh-family invalidation, accurate `isCurrent`.
- **Phase 3.6 — Complete Integration, Concurrency & Security Testing:**
  - *Objective:* Add `tests/auth-part3-db.test.ts` & `tests/auth-part3-routes.test.ts`, update `auth.test.ts`, `tenant-guard.test.ts`, `migrations-runner.test.ts`, and verify full `crm_test` suite (`test:all`, `test:isolation`, `lint`, `typecheck`, `build`).
  - *Dependencies:* Phases 3.1–3.5.
  - *Acceptance:* 100% pass across all new & existing suites with zero regressions.

---

## 14. Approved Decisions, Dependencies & Blockers

1. **Decision 1 — Existing-User Invitation Acceptance (APPROVED):** Existing users can never have their password overwritten via unauthenticated `/api/auth/invitations/accept` (returns `409` without consuming the token). Existing users must authenticate with their existing account and call `POST /api/auth/invitations/accept-existing`, which verifies `actor.email === invitation.email`, preserves existing password and memberships, and consumes the invitation atomically.
2. **Decision 2 — Revoke-Other-Sessions Scope (APPROVED):** `POST /api/auth/sessions/revoke-others` revokes all other active sessions and refresh token families **account-wide across all institutes** for the authenticated `user_id`, keeping only `req.auth.sessionId` active while enforcing strict `user_id` ownership and preserving institute-level data isolation.
3. **Email / Out-of-Band Delivery Provider (Remaining External Blocker for Prod Password Reset):** No email provider (SES/SMTP) exists in the repo. Code will ship with an injectable `PasswordResetDelivery` interface + fake test adapter; real user password-reset delivery in staging/production requires an email provider decision.

---

## 15. First Five Implementation Tasks (In Dependency Order)

1. **Create `db/migrations/010_auth_invitations_resets_sessions.sql`** with `auth_invitations`, `auth_password_resets`, `idx_auth_sessions_user_institute_active`, and all 9 `auth_executor`-owned `SECURITY DEFINER` functions (reflecting Decisions 1 & 2) + least-privilege grants.
2. **Add DB-level & concurrency tests in `tests/auth-part3-db.test.ts`** (including existing-user non-overwrite, email-match enforcement, and cross-institute account-wide revoke-others) and update `tests/auth.test.ts`, `tests/tenant-guard.test.ts`, and `tests/migrations-runner.test.ts` against disposable `crm_test`.
3. **Add TTL constants (`src/auth/config.ts`) and typed repository wrappers (`src/auth/authRepository.ts`)** matching migration `010` signatures verbatim.
4. **Wire Part 3 routes into `src/auth/routes.ts`** (invitations create/validate/accept/accept-existing, password reset request/confirm with injectable delivery, and session listing/revocation/revoke-others).
5. **Add `tests/auth-part3-routes.test.ts`** and run full `npm run test:all`, `npm run test:isolation`, `npm run lint`, `npm run typecheck`, and `npm run build` against disposable `crm_test`.

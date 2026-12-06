# Deployment readiness — 6 December 2026

**Status: NOT VERIFIED FOR DEPLOYMENT.**

## Verified locally on 6 December

- `npm run lint`: passed.
- `npm run typecheck`: passed.
- `npm run build`: passed.
- `npm run test:all` and `npm run test:isolation`: blocked before tests because `TEST_DATABASE_URL` was not set. Docker Engine access was denied and neither documented local database port was listening.
- The requested tenant-guard test setup and typed route scanner are already present.

## Verified on staging on 1 December only

Prior dated evidence records HTTP 200 from `/health` and `/ready`, a synthetic webhook duplicate response, and a failing-job retry/replay run. The task definition check reported no attendance device token, so attendance scenarios were blocked. These observations have not been repeated against the current deployment.

## Still required

Obtain a successful database-backed test run in the disposable `crm_test` environment; check current CI and staging deploy status; verify the current health/readiness endpoints and attendance token configuration; then complete the outstanding staging scenarios. Video object deletion requires approval of the exact keys first. The failing physical-machine test, real Razorpay TEST checkout over HTTPS, and registrations remain undone.

No deployment is approved by this document. Local lint, typecheck, and build results alone do not verify staging readiness. Full command evidence: `docs/evidence/local-verification-2026-12-06.md`.


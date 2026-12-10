# Local verification — 10 December 2026

## Passed

- `npm run typecheck`
- `npm run build`
- `npm run test:isolation`: 99 tests passed across 3 files, using the non-superuser `app_user` against a disposable local PostgreSQL 19 database.
- `npm test`: 72 tests passed across 9 files. Includes attendance, Razorpay webhook deduplication, fake-S3 upload/playback/expiry/quota, queue retries/failure/replay, and ops routes.
- End-to-end attendance simulator: see `local-attendance-e2e-2026-12-10.md`.

## Incomplete local checks

- `npm run lint` reports 12 issues in current workspace edits: `src/auth/password.ts` uses `@ts-ignore`; `src/auth/argon2-mock.js` has an unused parameter; and untracked `start-server.js` has missing Node global declarations. These workspace files were not edited for this task.
- `npx vitest run` completed 405 assertions across 34 test files, then exited nonzero after an unexpected worker exit (one of 35 files not reported as passed). Retrying with two fork workers produced the same runner error. The narrower isolation and experiment suites above pass.
- `npx vitest run --pool=threads --maxWorkers=1` exited with a Windows process error before producing test results.

This is local evidence only. It does not verify current AWS staging, physical machine delivery, real Razorpay checkout, or S3-compatible cloud storage.

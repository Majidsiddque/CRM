# Local verification follow-up — 10 December 2026

This follow-up supersedes the earlier same-day note that recorded an incomplete Vitest run. It does not change the historical result recorded there.

- Runtime: bundled Node.js 24.22.3 (project CI and Docker use Node 22).
- `npm run lint`: passed.
- `npm run typecheck`: passed.
- `npm run build`: passed.
- `npm run test:all`: passed, 434 tests across 37 files, including database-backed authentication and tenant isolation suites.
- Authentication uses the `argon2` package's real Argon2id hash/verify implementation; `src/auth/argon2-mock.js` was removed.

The shell's Node.js 20.20.2 is below the project's supported Node 22+ runtime and did not complete native Argon2 verification. Terraform `fmt -check -recursive` passed; `terraform validate` could not complete because the AWS provider plugin crashed while serving `GetProviderSchema`.

No production secrets or customer data are included in this note. Staging deployment remains pending HTTPS, authentication runtime configuration, and cloud-side prerequisites described in `EXPERIMENT_RESULTS.md`.

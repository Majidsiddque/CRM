# Quick start

This is a command checklist, not a deployment approval. Do not use sample credentials as real credentials; keep secrets in the local environment and never paste their values into logs or reports.

## Local verification

From the repository root, run these in order:

```powershell
docker info
docker compose up -d --wait
npm ci
npm run lint
npm run typecheck
npm test
npm run test:isolation
npm run test:all
npm run build
```

Save command output in `docs/evidence/` and redact credentials, account identifiers, IP addresses, load balancer hostnames, and ARNs. Do not change or skip tests to make a run pass.

## Staging verification

Pushes to `main` run the checked-in workflow in `.github/workflows/ci.yml`. The workflow defines a `build` job, runs isolation tests in that job, and makes `deploy-staging` depend on `build`. Record the run-specific API output before reporting a result. After a successful deployment, record `/health` and `/ready`, then record each experiment’s raw response and byte count.

## Current evidence

On 1 December 2026, local Docker Engine access was denied, so local npm checks were not run. The exact error is recorded in `docs/evidence/local-verification-2026-12-01.md`. Staging results for that date are in the matching dated evidence files. The current readiness summary is `DEPLOYMENT_READY.md`.

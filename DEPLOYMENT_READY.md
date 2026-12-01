# Deployment readiness — 1 December 2026

**Status: NOT VERIFIED.** Today’s local run could not access the Docker Engine, and no npm checks or deployed-version staging checks ran. The exact Docker output and the commands not run are recorded in `docs/evidence/local-verification-2026-12-01.md`.

The previous readiness draft contained test totals and a production-ready conclusion that are not supported by today’s evidence. Those claims have been removed. Do not use this file as deployment approval.

Before treating a deployment as ready, obtain a successful local or CI build, verify the `build` and `deploy-staging` jobs for the pushed commit, confirm `/health` and `/ready`, and rerun the required staging scenarios. See `docs/evidence/ci-isolation-2026-12-01.md` for the workflow structure and the CI/branch-protection status available today.

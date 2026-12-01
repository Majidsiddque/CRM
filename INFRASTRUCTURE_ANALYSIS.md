# Infrastructure status — 1 December 2026

This note records only evidence available in the repository. It does not certify production readiness.

The dated infrastructure evidence records an apply result of 25 resources added, 3 changed, and 0 destroyed. That is evidence of an infrastructure apply, not proof that the application was deployed or that its staging experiments passed. See `docs/evidence/infrastructure-apply.md` for the recorded apply and follow-up checks.

Today’s local verification could not access Docker, so compose-backed tests were not run. The staging video/storage test was blocked because no approved object keys were provided. The CI workflow definition contains isolation testing inside `build` and sets `deploy-staging` to depend on `build`; today's run-specific build/deploy results and main branch protection remain outstanding. See `docs/evidence/local-verification-2026-12-01.md`, `docs/evidence/staging-video-storage-2026-12-01.md`, and `docs/evidence/ci-isolation-2026-12-01.md`.

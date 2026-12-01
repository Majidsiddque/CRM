# Experiment results — 1 December 2026

Today’s staging checks used the remote `main` version whose build and deploy-staging jobs succeeded. Local verification was blocked: Docker 29.9.3 could not access the Engine, and compose returned permission denied. The requested npm commands were not run. Raw diagnostics are in `docs/evidence/local-verification-2026-12-01.md`.

**Payments.** The deployed staging endpoint received the synthetic signed webhook twice. It returned HTTP 200 `recorded` and then HTTP 200 `duplicate`. The helper’s database follow-up failed because its local database connection was refused, so the row count was not verified. This confirms synthetic webhook idempotency only. A real Razorpay TEST checkout over HTTPS remains untested. See `docs/evidence/staging-payments-2026-12-01.md`.

**Attendance machines.** Today’s simulator rerun was blocked because the deployed task definition has no attendance device token configured. Prior dated simulator evidence covers normal punches, duplicate resend, a clock 90 minutes fast, and a 20-punch backlog sent twice; those results are synthetic. The physical machine has not been verified against the receiver. See `docs/evidence/staging-attendance-2026-12-01.md` and the dated prior run it references.

**Video and storage.** No upload, playback, expiry, quota, or cleanup request was made today because no approved object keys were supplied. No storage objects were deleted and no test objects were created. Those checks remain blocked, and today’s bucket count is unverified. See `docs/evidence/staging-video-storage-2026-12-01.md`.

The failing-job check reached five attempts with observed intervals of 5.532, 9.827, 20.582, and 39.428 seconds. The failed row was present, the ops page loaded, and the replay route returned HTTP 200. Staging `/health` and `/ready` also returned HTTP 200. Raw results are in `docs/evidence/staging-jobs-2026-12-01.md` and `docs/evidence/staging-health-2026-12-01.md`. HTTPS checkout, physical-device use, and today’s payment database row count remain untested.

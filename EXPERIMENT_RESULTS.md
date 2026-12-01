# Experiment results — 1 December 2026

Today’s verification did not reach staging. The local Docker CLI reports version 29.9.3, but `docker info` and `docker compose up -d --wait` both failed because this process was denied access to the Docker Engine named pipe. The requested compose-backed npm checks were therefore not run. The exact command output is in `docs/evidence/local-verification-2026-12-01.md`.

**Payments.** No payment webhook was replayed against the deployed version today. Existing dated evidence describes a synthetic signed webhook and duplicate delivery only; it does not prove a real Razorpay checkout or HTTPS delivery. Real Razorpay TEST checkout over HTTPS remains untested. See `docs/evidence/staging-payments-2026-11-30.md` for the prior run.

**Attendance machines.** No simulator scenario was rerun today. Prior dated evidence covers simulator inputs for normal punches, duplicate resend, a clock 90 minutes fast, and a 20-punch outage backlog sent twice. Those results are simulator-only. The physical attendance machine has not been verified against the receiver. See `docs/evidence/staging-attendance-2026-11-30.md` for the prior run.

**Video and storage.** No upload, playback, expiry, quota, or cleanup request was run today. The new staging sequence remains blocked because no approved object keys were supplied. No storage objects were deleted. See `docs/evidence/staging-video-storage-2026-11-30.md` for prior dated evidence; it does not establish today’s bucket state.

The deployed-version checks for payments, attendance, and jobs were not run today. Real HTTPS setup and staging access also remain outstanding. No claim here treats prior simulator or staging evidence as a verification performed today.

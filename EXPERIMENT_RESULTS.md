# Experiment results — 28 November 2026

**Payments:** All 61 local tests passed, including Razorpay webhook and duplicate-delivery coverage. The staging backend is healthy, but no real Razorpay payment or duplicate webhook was sent. Next: configure staging database/payment credentials and run a test-mode payment plus webhook replay.

**Attendance machines:** Local tests passed for raw intake, deduplication, clock offset, and outage replay. The staging simulator completed handshakes, but all punch uploads returned HTTP 500 because staging has no database; no punch was saved. No physical machine details were supplied. Next: provide machine arrival/model details and provision staging database before retrying.

**Video and storage:** Local fake-S3 tests passed for upload, quota refusal, expiry behavior, and storage failure. No real staging upload was possible: staging has no configured object-storage resource. Next: configure staging storage and database, then verify playback expiry and quota refusal with a real video.

The staging deployment succeeded for commit `2acb24fc5a7d271899b25488f6e2c8d995f62c50`; ECS is healthy. See `docs/evidence/` for deployment and simulator outputs.

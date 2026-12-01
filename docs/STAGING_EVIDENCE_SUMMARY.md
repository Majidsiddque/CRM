# Staging Evidence Summary — 1 December 2026

Today’s local verification could not access Docker, so compose-backed local tests did not run. Staging checks were not rerun today. The raw Docker diagnostics are in `docs/evidence/local-verification-2026-12-01.md`; dated staging evidence from 30 November remains historical and is not presented as a result from today.

| Experiment | Verified today | Current evidence and limits |
| --- | --- | --- |
| Payments | Yes, synthetic webhook only | Deployed staging returned HTTP 200 `recorded`, then HTTP 200 `duplicate`. The helper's local DB lookup was blocked, so row count was not checked. Real Razorpay TEST checkout over HTTPS remains untested. |
| Attendance machine | No | Simulator rerun was blocked because the deployed task definition has no attendance device token. Prior scenarios are simulator-only; the physical machine has not been tested against the receiver. |
| Video and storage | No | No upload, playback, expiry, quota, or counter check was run today. Cleanup and the fresh sequence are blocked because no approved deletion keys were supplied. No objects were deleted. |
| Background jobs | Yes | The deployed failing job reached five attempts; observed retry intervals were 5.532, 9.827, 20.582, and 39.428 seconds. The failed row was present, the ops page loaded, and the replay route returned HTTP 200. |

The experiment status and evidence references are recorded in `docs/experiment-status.json`. Staging `/health` and `/ready` both returned HTTP 200 today. Local npm checks remain blocked by Docker Engine access.

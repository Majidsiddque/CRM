# Staging video and storage experiment — 2026-11-30

**Verdict: PARTLY PROVEN — values below are from the user's earlier report, not a fresh run in this turn.** The original raw commands and HTTP response bodies were not available in the repository or attachment; they are not reconstructed here.

## Reported results

| Check | Reported result |
| --- | --- |
| Video upload | HTTP 201; 1,048,576 bytes |
| Signed playback link | HTTP 200; full bytes received; link expiry configured for 300 seconds |
| Playback after expiry | HTTP 403 |
| Storage quota | HTTP 413 at limit; `usedBytes=52,428,800`, `limitBytes=52,428,800` |

**Commands/output:** Not supplied with the earlier report; no fresh commands were run for this task. The numbers above are explicitly attributed to the user's report and are not represented as independently reproduced evidence.

**Next:** Re-run the upload, playback, expiry, and quota checks and save their raw HTTP responses and timestamps in this evidence directory.

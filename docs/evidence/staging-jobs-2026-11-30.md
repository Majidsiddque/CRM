# Staging queue experiment — 2026-11-30

**Result: PASS for retry schedule, failed row, ops inspection, and replay; the deliberately unregistered job predictably fails again after replay.**

Backend task definition revision 20 was deployed with `JOB_MAX_ATTEMPTS=5` (image tag `494aecc8eb91250ea2532ad8ea8d44e9d42f2aa6-1`). Source applies retry waits of 5, 10, 20, then 40 seconds. An ops-token authenticated `POST /api/jobs` returned HTTP 202 for job `ffd381d6-a755-4bdd-b4fc-0759dea46447`, kind `experiment.always_fails`. Its `run_at` was 2026-11-30T17:03:13.021Z; `failed_jobs` recorded attempts=5 at 17:04:28.750Z (75.7 seconds elapsed) with error `No handler registered for job kind: experiment.always_fails`.

A one-off ECS database watcher captured the exact retry schedule on replay:

| Attempt | Observed state time (UTC) | Next `run_at` (UTC) | Wait |
|---|---|---|---|
| 1 | 17:06:13.356 | 17:06:18.356 | 5 s |
| 2 | 17:06:18.387 | 17:06:28.387 | 10 s |
| 3 | 17:06:28.444 | 17:06:48.444 | 20 s |
| 4 | 17:06:48.547 | 17:07:28.547 | 40 s |
| 5 | 17:07:28.741 | failed 17:07:28.748 | terminal |

`POST /api/jobs/failed/{id}/replay` returned `{"replayed":true,"jobId":"ffd381d6-a755-4bdd-b4fc-0759dea46447"}`. The failed row was recreated with attempts=5, and `replayed_at=2026-11-30T17:06:13.251Z`. The job fails again because this experiment intentionally used an unregistered kind; register a real handler for production work. `GET /api/jobs/failed` without the ops token returned HTTP 401. `/ops/jobs/failed` returned HTTP 200 and contains the token-entry UI; its data and replay APIs enforce the token.

Raw database watcher messages and HTTP/API outputs are saved in `docs/evidence/staging-jobs-watch-2026-11-30.txt`. No credentials or payload secrets were recorded.

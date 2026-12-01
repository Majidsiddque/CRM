# Staging failed-job retry and replay — 1 December 2026

Target version: the deployed remote main version recorded in `docs/evidence/ci-isolation-2026-12-01.md`. Task definition reported `JOB_MAX_ATTEMPTS=5`.

The ops page was requested, then the page-backed failure job was created through its API. The failed row and replay route were checked with the configured ops token; no token or endpoint hostname is included.

Raw output (IDs, credentials, and hostnames redacted):
```text
OPS_PAGE status=200 body_bytes=4650 has_failed_jobs=true has_replay_control=true
CREATE status=401 body={"error":"valid x-ops-token required"}
```
Process exit code: 2


Retry with the staging ops secret retrieved into process memory only; the value was not printed or saved. Raw output:
``text
OPS_PAGE status=200 body_bytes=4650 has_failed_jobs=true has_replay_control=true
CREATE status=202 id_present=true body={"id":"<PLACEHOLDER>","kind":"ops.demo.fail","payload":{"demo":true},"status":"queued","attempts":0,"run_at":"2026-12-01T15:45:01.138Z"}
ATTEMPT number=1 status=queued seconds_since_prior=n/a run_at=2026-12-01T15:45:06.376Z
ATTEMPT number=2 status=queued seconds_since_prior=5.532 run_at=2026-12-01T15:45:16.387Z
ATTEMPT number=3 status=queued seconds_since_prior=9.827 run_at=2026-12-01T15:45:36.403Z
ATTEMPT number=4 status=queued seconds_since_prior=20.582 run_at=2026-12-01T15:46:16.436Z
ATTEMPT number=5 status=failed seconds_since_prior=39.428 run_at=2026-12-01T15:46:16.436Z
FAILED_ROW exists=true attempts=5 error_present=true
REPLAY_ROUTE status=200 replayed=true
`` 
Exit code: 0

Initial authorization attempt using the local `.env` ops token: **BLOCKED**, HTTP 401; no job was created by that attempt.
Raw response: `CREATE status=401 body={"error":"valid x-ops-token required"}`.
The retry retrieved the staging ops secret into process memory only (not printed or saved), then created and replayed the test job successfully as recorded above.

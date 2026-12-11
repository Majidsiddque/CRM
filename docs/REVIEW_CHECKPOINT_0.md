# Review Checkpoint 0 — experiments and registrations

**Date:** 11 December 2026
**Decision asked of reviewers:** accept the four experiments as proven in automated tests, and approve the three unblocking actions at the end so they can be proven on staging.

## Experiment results

| Experiment | Proven | Not yet proven | Blocker |
|---|---|---|---|
| Payments | Signature check, a duplicate webhook stored once, outbox hand-off. CI replays a duplicate webhook on every build. TEST keys accepted by Razorpay. | Real TEST checkout on staging | Staging HTTPS |
| Attendance machine | Raw storage untouched, duplicate punch stored once, wrong clock corrected, backlog replayed (simulator) | Any real device | **No real machine exists**; make and model unknown |
| Video and storage | Temporary upload link, size/type/signature checks, limit and usage meter, virus scan, expiring play link (fake S3) | Real S3 upload and scan on staging | Bucket full (50/50 MiB); no ClamAV on staging |
| Messaging | One WhatsApp template sent and received (10 Dec); credentials kept in GitHub `production` secrets and the server's `.env.production`, none in code | Delivery-status webhook; sends after 10 Dec | Token expired; `META_APP_SECRET` missing |

Full note: `EXPERIMENT_RESULTS.md`.

## Registrations status

| Item | Real status (checked 11 Dec) | Chased? |
|---|---|---|
| Telecom registration | Unknown: no provider, reference or contact on record | No: no recipient |
| WhatsApp | Account exists and works for testing; production/business verification unreadable (token expired) | No: no WABA ID or contact |
| Razorpay | Account exists in **TEST mode** only; live activation not evidenced | No: no merchant ID or contact |
| Store accounts | Unknown: no store names or references on record | No: no recipient |

Tracker: `REGISTRATIONS_TRACKER.csv`. Draft chase emails: `docs/registrations/followups/`.

## Engineering controls in place

- **Data separation:** CI runs the isolation tests on every PR and push. A deliberately added leak failed the build (PR #15, 43 failing tests). Blocking the *merge* of a failing PR still needs a repo admin to turn on branch protection.
- **Logs and errors:** every request gets an `x-trace-id` and one structured JSON log line. Server errors, failed jobs, worker errors and process crashes are sent to `ERROR_TRACKING_ENDPOINT`. No collector is configured on staging yet.
- **Jobs and outbox:**
  - Retry waits double each time (5 s, 10 s, 20 s, …, capped at 1 hour).
  - Jobs that run out of retries go to the `failed_jobs` table, where `/ops/jobs/failed` lists them and `POST /api/jobs/failed/:id/replay` replays one.
  - Payment events are saved in the same transaction as the payment (the outbox), so they survive a restart.
  - Jobs abandoned mid-run by a restart are picked up again after their lease expires (new this week).
- **Storage:** temporary upload links, type/size/signature checks, storage limit, usage meter, ClamAV scan that refuses uploads if the scanner is unavailable.

## Actions needed from reviewers

1. **Hosting:** AWS staging was shut down on 11 Dec; hosting moves to a Hostinger VPS at `api.crm.deepshitech.online`. Buying the VPS and adding the DNS record unblocks all live experiments.
2. **WhatsApp:** a permanent Meta System User token and `META_APP_SECRET`, saved as GitHub `production` environment secrets (see `docs/HOSTINGER_DEPLOYMENT.md`).
3. **Registrations:** a reference number, owner and contact for each of the four items, so we can send the chase emails.
4. **Repo owner:** run `scripts/protect-main.sh` to require the `build` check before merging.
5. **Video bucket:** decide whether to delete the 3 test videos or raise the limit, and choose where ClamAV runs on staging.

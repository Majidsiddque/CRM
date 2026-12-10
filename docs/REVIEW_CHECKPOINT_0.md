# Review Checkpoint 0 — CRM experiments and delivery

**Date:** 10 December 2026  
**Status:** Review material prepared; external confirmations and staging prerequisites remain open.

## Experiment outcomes

| Area | Evidence | Checkpoint result |
|---|---|---|
| Payments | Local signed/deduplicated webhook tests passed; historical staging replay evidence has a failed row-count assertion. | Local behavior demonstrated; live Razorpay TEST checkout over HTTPS remains unverified. |
| Attendance | Local simulator passed duplicate, clock drift, outage resend, backlog replay and auth checks. | **No physical device exists in the project records; it has not arrived. Make, model and serial are unknown.** |
| Video/storage | Fake-S3 upload, expiring playback link, and quota tests passed. New work adds temporary upload reservations, size/type/signature checks, meter, and ClamAV support. | Real cloud upload, expiry and scanning remain unverified; staging bucket is at the 50 MiB cap and no scanner endpoint is configured. |
| Messaging | A local test send loaded its configuration from AWS Secrets Manager; Meta returned HTTP 200, and the user confirmed receiving the message. | Send-and-receive test passed. Delivery-status callbacks and incoming replies remain unverified because webhooks are not configured. Local secret is named `whatsapp`; staging expects `crm-staging/whatsapp-credentials`, which is absent. |

## Delivery controls

- CI runs `npm run test:isolation` as a named required build step. This detects institute-to-institute access regressions in the tested paths. The check is not enforced as a GitHub branch-protection rule because the connected account lacks repository-admin permissions.
- Jobs use increasing retry waits and a failed-job ledger/replay route. Payment outbox events are committed with their payment record and relayed idempotently into the jobs queue.
- HTTP responses and structured request logs carry `x-trace-id`; a configured `ERROR_TRACKING_ENDPOINT` receives error events. The local collector test passed; no endpoint/token is configured in staging.
- Storage upload reservations enforce quota before issuing a signed POST policy. Upload completion verifies content type, exact length and file signature, then requires a ClamAV scan in production.
- Local typecheck/build passed. The experiment suite passed 76/76; messaging/infrastructure 39/39; trace/scanner 8/8; data separation 99/99. The complete run had 412 tests pass, but Vitest reported one unexpected worker exit and exited nonzero. Terraform fmt/validate passed.

## Open actions

1. Provision staging HTTPS: hostname, issued ACM certificate, allowed HTTPS origin, and runtime auth secrets.
2. Create the expected `crm-staging/whatsapp-credentials` secret in staging and configure the Meta webhook to confirm message delivery. The local test used a separately named secret; no credentials or message identifiers are recorded in this note.
3. Provide source evidence, owners, submission references, and contacts for the four registration rows. Current status is unknown, and no follow-up has been sent.
4. Configure and validate a reachable ClamAV service for staging. Current uploads fail closed until this is done.
5. Configure an HTTPS `ERROR_TRACKING_ENDPOINT` and populate its token secret in staging.
6. Confirm whether to raise the video quota or explicitly authorize removal of existing staging objects before the cloud experiment.
7. Ask a repository admin to require the `build` check on protected branches.
8. Restore the real Argon2id password module before any backend release; the current workspace includes an existing temporary SHA-256 auth mock and must not be deployed.

Full narrative: `EXPERIMENT_RESULTS.md`. Tracker: `REGISTRATIONS_TRACKER.csv`.

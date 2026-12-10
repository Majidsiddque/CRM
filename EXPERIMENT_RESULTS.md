# Experiment results and Review Checkpoint 0 — 10 December 2026

## Payments

The Razorpay webhook verifies signatures and deduplicates payment IDs. Local synthetic webhook tests passed. Historical staging evidence from 1 December shows one payment row on duplicate delivery, but its row-count assertion failed and a real TEST checkout over HTTPS was not completed. Current staging is still on task definition 21 and has no HTTPS listener, so payment behavior is not currently verified against the live backend.

## Attendance machine

The simulator passed locally: duplicate resend preserved both raw uploads but created only three unique punches; a simulated outage resent successfully; a clock 90 minutes ahead was corrected by −5,400 seconds; and a five-punch backlog was replayed and marked late. **No physical attendance machine has arrived. Make/model and serial are unknown.** Real machine protocol compatibility and staging delivery remain unverified. Details are in `docs/machine-setup.md` and `docs/evidence/local-attendance-e2e-2026-12-10.md`.

## Video and storage

Fake-S3 tests passed for upload, signed playback links, expiry, quota accounting, and rejection at the limit. The service now also has expiring upload reservations, file size/MIME/signature validation, a usage counter, and ClamAV scanning support that fails closed in production. Cloud upload/playback and malware scanning have not been run. The staging bucket already contains 50 MiB against a 50 MiB quota; no existing objects were changed. Staging has no configured ClamAV endpoint.

## Messaging

The WhatsApp Cloud API sender loaded its configuration from AWS Secrets Manager and sent one template message to the Meta test recipient. Meta returned HTTP 200 with a message ID, and the user confirmed the message arrived in WhatsApp, so the send-and-receive experiment succeeded. The delivery-status webhook is not configured, so webhook callbacks and incoming replies remain unverified. The secret used for this local test is named `whatsapp`; the staging deployment expects `crm-staging/whatsapp-credentials`, which is not present in staging. No recipient number, token, or message ID is recorded here.

## Checkpoint decision and delivery status

Local typecheck/build, core experiment tests (76/76), tenant isolation (99/99), and database-independent unit checks (64/64) passed. The full run had 412 assertions pass, but one Vitest worker exited unexpectedly, so the command returned nonzero. Terraform formatting passed; validation could not reach the AWS provider registry. The outbox records payment events in the same transaction as payment data and relays them idempotently into the queue. Request logs include a trace ID and report errors to a configured HTTP collector. CI runs isolation as a required step in the `build` job, but repository branch protection still needs admin action. Staging health is HTTP 200, but deployment is blocked by missing HTTPS and auth runtime configuration. Registration statuses remain unverified because source records, owners, and contacts were not provided; no follow-up was sent. See `docs/evidence/registrations-2026-12-10.md`.

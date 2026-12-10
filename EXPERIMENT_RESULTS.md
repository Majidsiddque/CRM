# Experiment results and Review Checkpoint 0 — 10 December 2026

## Payments

The Razorpay webhook verifies signatures and deduplicates payment IDs. Local synthetic webhook tests passed. Historical staging evidence from 1 December shows one payment row on duplicate delivery, but its row-count assertion failed and a real TEST checkout over HTTPS was not completed. Current staging is still on task definition 21 and has no HTTPS listener, so payment behavior is not currently verified against the live backend.

## Attendance machine

The simulator passed locally: duplicate resend preserved both raw uploads but created only three unique punches; a simulated outage resent successfully; a clock 90 minutes ahead was corrected by −5,400 seconds; and a five-punch backlog was replayed and marked late. **No physical attendance machine has arrived. Make/model and serial are unknown.** Real machine protocol compatibility and staging delivery remain unverified. Details are in `docs/machine-setup.md` and `docs/evidence/local-attendance-e2e-2026-12-10.md`.

## Video and storage

Fake-S3 tests passed for upload, signed playback links, expiry, quota accounting, and rejection at the limit. The service now also has expiring upload reservations, file size/MIME/signature validation, a usage counter, and ClamAV scanning support that fails closed in production. Cloud upload/playback and malware scanning have not been run. The staging bucket already contains 50 MiB against a 50 MiB quota; no existing objects were changed. Staging has no configured ClamAV endpoint.

## Messaging

The repository has the WhatsApp Cloud API sender, adapter, webhook signature verification, and tests, but no real send was made: no WhatsApp credential values or test recipient were found in `.env` or repository records. Terraform now defines a shared Secrets Manager secret and runtime references, and the sender can load a JSON secret using the AWS SDK without printing values. The secret resource/value has not been provisioned in staging, and a successful Meta API acceptance/webhook-delivery result is unavailable.

## Checkpoint decision and delivery status

Local typecheck/build, 76/76 experiment tests, 39/39 messaging/infrastructure tests, 8/8 observability/scanner tests, and 99/99 isolation tests passed. The full run had 412 tests pass; one Vitest worker exited unexpectedly, so that overall command returned nonzero. Terraform formatting/validation passed. The outbox now records payment events in the same transaction as the saved payment and relays them idempotently into the queue after restart. Request logs now include a trace ID and report errors to a configured HTTP collector. CI runs isolation as a named required build step, but repository branch protection still requires admin action. Current staging health/readiness are HTTP 200, but deployment is blocked by missing HTTPS certificate/origin and auth secrets. Registration statuses remain unverified because submissions, acknowledgements, owners and contacts were not provided; no follow-up was sent. See `docs/evidence/registrations-2026-12-10.md`.

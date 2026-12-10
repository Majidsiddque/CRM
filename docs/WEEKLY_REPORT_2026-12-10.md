# CRM weekly report — week ending 10 December 2026

## Completed

- Verified the attendance receiver locally with a machine simulator, covering raw-punch retention, duplicate delivery, clock correction, outage retry, backlog replay, and token rejection.
- Implemented an outbox table/relay; payment events are now saved atomically with the payment and handed to the durable jobs queue.
- Added request trace IDs, structured request/error logs, and a configurable error-reporting endpoint.
- Extended file storage with expiring upload links and reservations, quota accounting, size/type/signature checks, and ClamAV scanning support that fails closed in production.
- Added AWS Secrets Manager support and Terraform runtime references for WhatsApp credentials. No secret values were found locally, so no values were copied or exposed.
- Updated the registration tracker to represent the evidence accurately: every registration status is unverified, and no follow-up was sent without recipient/contact details.
- Prepared Review Checkpoint 0 experiment results.

## Verification and open items

Local lint, typecheck/build passed. The experiment suite passed 76/76, messaging/infrastructure checks 39/39, observability/scanner checks 8/8, and isolation 99/99. The full run recorded 412 passing tests, but Vitest reported an unexpected worker exit and returned nonzero. Terraform fmt/validate passed. Full cloud experiments remain unverified. Staging has no HTTPS listener, missing auth configuration, an at-cap 50 MiB bucket, and no configured ClamAV or error-tracking endpoint. No physical attendance machine has arrived; make/model/serial are unknown. No WhatsApp credential bundle or registration contact data was available. GitHub branch protection needs repository-admin access. The existing local password module uses a temporary SHA-256 mock instead of Argon2id and cannot be released.

## Next actions

Obtain staging domain/certificate and auth secrets; populate the WhatsApp secret bundle; provide registration source/contact details; configure ClamAV; decide quota increase versus object cleanup; and have a repository admin require the `build` check.

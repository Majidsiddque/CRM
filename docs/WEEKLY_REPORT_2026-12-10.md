# CRM weekly report — week ending 10 December 2026

## Completed

- Verified the attendance receiver locally with a machine simulator, covering raw-punch retention, duplicate delivery, clock correction, outage retry, backlog replay, and token rejection.
- Implemented an outbox table/relay; payment events are now saved atomically with the payment and handed to the durable jobs queue.
- Added request trace IDs, structured request/error logs, and a configurable error-reporting endpoint.
- Extended file storage with expiring upload links and reservations, quota accounting, size/type/signature checks, and ClamAV scanning support that fails closed in production.
- Added AWS Secrets Manager support and Terraform runtime references for WhatsApp credentials. The user confirmed receipt of the Meta test template sent locally; webhook status callbacks remain unconfigured.
- Updated the registration tracker to represent the evidence accurately: every registration status is unverified, and no follow-up was sent without recipient/contact details.
- Prepared Review Checkpoint 0 experiment results.

## Verification and open items

Local lint, typecheck, and build pass. The core experiment suite passed 76/76, tenant isolation 99/99, and database-independent unit checks 64/64. The complete suite executed 412 passing assertions but returned nonzero because Vitest reported an unexpected worker exit (36/37 files); repeating serially reproduced it. Terraform formatting passed; validation could not download the AWS provider because the Terraform registry was unreachable. AWS staging inspection found the ECS service active with 1/1 tasks and HTTP health 200, but the load balancer has only an HTTP listener. The task definition lacks auth runtime configuration/secrets, so deploying the current backend would not be safe. The local WhatsApp test message was received by the user, but webhook status callbacks remain unconfigured and the local secret name differs from the one expected by staging. Full cloud experiments remain unverified. No physical attendance machine has arrived; make/model/serial are unknown. Registration contact/source data was unavailable. GitHub branch protection still needs repository-admin access. The existing local password module uses a temporary SHA-256 mock instead of Argon2id and cannot be released.

## Next actions

Obtain staging domain/certificate and auth secrets; create the expected staging WhatsApp secret and configure delivery webhooks; provide registration source/contact details; configure ClamAV; decide quota increase versus object cleanup; and have a repository admin require the `build` check.

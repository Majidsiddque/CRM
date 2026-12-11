# CRM weekly report — week ending 11 December 2026

## Done this week

- **Review Checkpoint 0 prepared.** There is now one results note covering the payments, attendance machine, video/storage and messaging experiments (`EXPERIMENT_RESULTS.md`), plus the checkpoint pack (`docs/REVIEW_CHECKPOINT_0.md`).
- **Registrations tracker updated with checked facts.** Razorpay exists in TEST mode only, and its keys work. The WhatsApp account exists, but its token expired, so its production status can't be read. Nothing is on record for the telecom registration or the store accounts. No chase emails were sent, because none of the four items has a reference number or contact.
- **Attendance machine confirmed absent.** Staging logs show only simulator and CI devices. Make and model are unknown.
- **Messaging credentials moved out of AWS.** With hosting moving to Hostinger, the AWS secret store is being deleted. The WhatsApp credentials now belong in the GitHub `production` environment secrets, and each deploy copies them into the server's `.env.production`. Nothing sensitive is in the code or git history. One WhatsApp template was sent and received on 10 December.
- **Data separation proven to fail the build.** A deliberately leaky change (PR #15) failed CI with 43 failing tests and was closed.
- **Background jobs hardened.** Jobs left half-finished by a restart are now retried. Failed jobs, worker errors and crashes are logged as structured JSON and sent to error tracking. This sits alongside the existing growing retry waits, failed-jobs table, replay page and payment outbox.
- **Storage service complete in code.** It has temporary upload links, type/size/signature checks, a storage limit, a usage meter and virus scanning.
- **Deploy pipeline unblocked.** The GitHub deploy role was missing one AWS permission, and it now has it. The deploy stops safely at the next step until HTTPS and the login secrets exist.
- **Removed a fake password-hashing shortcut** that had briefly replaced real Argon2id hashing. The tests caught it, because two hashes of the same password came out identical.

## Not done and why

| Item | Blocked on |
|---|---|
| Any experiment run end-to-end on staging | A staging domain for the HTTPS certificate |
| Further WhatsApp sends and delivery webhooks | Permanent Meta token and `META_APP_SECRET` |
| Chasing registrations | Reference numbers and contacts |
| Required check enforced on merge | Repo admin running `scripts/protect-main.sh` |
| Cloud video experiment | Decision on the full bucket; ClamAV on staging |
| Real attendance machine | Hardware has not arrived |

## Next week

1. Once a domain is supplied: issue the certificate, apply Terraform, deploy, and rerun all four experiments on staging.
2. Rewrite the results note with the staging outcomes.
3. Send the registration chases as soon as contacts arrive.

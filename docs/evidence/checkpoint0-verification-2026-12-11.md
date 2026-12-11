# Review Checkpoint 0 verification — 11 December 2026

All checks below were read-only unless stated. No secret values, phone numbers or message IDs are recorded.

## Registrations

| Item | What was checked | Result |
|---|---|---|
| Razorpay | Stored key prefix in `crm-staging/razorpay-key-id`; `GET https://api.razorpay.com/v1/payments?count=1` with the stored keys | Keys are `rzp_test_` (TEST mode). API returned HTTP 200 (1 test payment). No live keys exist, so live activation/KYC is not evidenced. |
| WhatsApp | `GET graph.facebook.com/v27.0/{phone_number_id}` for verified name, name status, quality and verification fields | HTTP 401, Graph error 190: the stored access token was a temporary token that **expired 10 Dec 2026 09:00 PST**. Business verification and display-name status could not be read. |
| Telecom | Repo, AWS account, Secrets Manager | No provider, reference, owner or contact anywhere. |
| Store accounts | Repo, AWS account, Secrets Manager | No store names, developer account IDs, references or contacts anywhere. |

No follow-up was sent: none of the four rows has a recipient or reference number. Drafts are in `docs/registrations/followups/`.

## Attendance machine

Searched CloudWatch log group `/ecs/crm-staging-backend` (14-day retention, i.e. everything still stored) for `/iclock` requests. Every device serial seen is a simulator or CI serial (`FAKE-1130`, `FAKE-FINAL-*`, `FAKE-STAGING-*`, `CI-46426703681-1`, ...). **No non-simulator serial has ever contacted staging.** No real attendance machine exists in the project's records; make and model are unknown.

## Messaging credentials moved to the shared secret store

- Tracked source and git history contain no WhatsApp/Meta token, Razorpay key or AWS key (the only `rzp_test_` matches are `xxxx` placeholders). `.env` is git-ignored.
- Created `crm-staging/whatsapp-credentials` (the name Terraform, CI and `.env.example` expect) from the hand-made `whatsapp` secret, added a generated `WHATSAPP_WEBHOOK_VERIFY_TOKEN` and the template defaults, and imported it into Terraform state (`aws_secretsmanager_secret.whatsapp_credentials`). Local state was backed up first.
- Verified `scripts/send-whatsapp-test.mjs`'s `validateConfig` accepts the new secret (no message sent).
- Still missing: `META_APP_SECRET` (from the Meta app dashboard; staging's task definition references it) and a permanent System User access token to replace the expired one. The old `whatsapp` secret was left in place; delete it after the new one is confirmed.

## Data separation is enforced by the build

Draft PR #15 added migration `015_deliberate_leak_do_not_merge.sql`, which disables row-level security on `people`. CI run 48769034791 **failed**: 43 tests failed, including every `tests/isolation.test.ts` cross-institute case and the API isolation tests. The PR was closed unmerged and the branch deleted.

GitHub branch protection (which blocks *merging* a red PR) still cannot be enabled: `GET/PUT repos/Majidsiddque/CRM/branches/main/protection` returns 404 for this account, which has push but not admin rights.

## Deploy pipeline

See `deploy-role-fix-2026-12-11.md`. The deploy now passes the infrastructure check and stops safely at missing auth secrets, which need the HTTPS certificate and full Terraform apply.

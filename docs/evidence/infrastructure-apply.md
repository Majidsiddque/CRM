# Staging infrastructure apply evidence

Date: 2026-11-30 (Asia/Kolkata)

Applied the reviewed `infra/staging/staging.plan` to AWS account `<AWS_ACCOUNT_ID>` in `ap-southeast-2`.

Terraform result: `Apply complete! Resources: 25 added, 3 changed, 0 destroyed.`

Read-only AWS checks after apply:

- RDS `crm-staging-postgres`: `available`, class `db.t4g.micro`, 20 GiB, encrypted, not publicly accessible.
- Video bucket `crm-staging-<AWS_ACCOUNT_ID>-videos`: all four public-access-block settings are `true`.
- ECS service `crm-staging-backend`: `ACTIVE`, desired 1, running 1, current task definition revision 15.
- `GET /health`: `{"status":"running"}`.
- Secrets Manager contains metadata for the DB URL, OPS token, and Razorpay test credentials. The sync script confirmed OPS_TOKEN plus Razorpay TEST key ID, key secret, and webhook secret were uploaded from `.env`. Secret values were not printed.

## Still blocked

The database schema migration and new backend deployment have not run. The ECS migration task definition currently points to the `bootstrap` image, and `/ready` returns 404 because the running backend is still the older revision. The workflow that builds and deploys the current source only runs for a push to `main`, after its required `build` job. The GitHub CLI is unavailable in this environment, and the user previously asked to handle pushes manually. No GitHub workflow deployment or staging experiment has been claimed as complete.

Next: push the committed feature branch through the user's normal review/merge process, configure the GitHub repository variable `AWS_ROLE_ARN` from Terraform output, and merge to `main` only after the required build check passes. Then verify the deploy workflow, `/ready`, and machine/video/jobs/payment experiments.

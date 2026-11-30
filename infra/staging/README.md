# Staging infrastructure (ap-southeast-2)

Terraform manages the existing ECS/Fargate service, ALB, ECR, log group and budget, plus a private single-AZ PostgreSQL instance, a private video bucket, scoped IAM roles, and empty Secrets Manager entries for runtime credentials. The database is encrypted, protected from public access and Terraform destruction, and reachable on port 5432 only from the ECS backend security group. The task role can access only `videos/*` in this bucket. No NAT gateway is created. S3 videos expire after 30 days and incomplete multipart uploads are aborted after one day.

## Plan review before apply

The existing $30 monthly budget is an alert threshold, not a spending cap. RDS adds ongoing charges to the existing ALB/Fargate staging cost. Review the plan and current AWS billing before applying it.

```powershell
cd infra/staging
terraform init
terraform plan -out=staging.plan
terraform show staging.plan
```

Stop after `terraform show` and review the exact create/update/destroy counts. The database has `prevent_destroy`; do not remove that guard or replace/destroy existing resources without explicit approval. After plan review and approval:

```powershell
terraform apply staging.plan
terraform output
```

The Terraform state contains infrastructure metadata and must stay out of Git. Secret values are never Terraform inputs or outputs.

## Secrets and first deploy

RDS creates and manages its administrator password in Secrets Manager. A one-off ECS migration task reads that AWS-managed secret, applies `db/schema.sql`, creates a random password for the existing restricted `app_user`, and writes its URL to `crm-staging/database-url`. It does not run `db/seed.sql`.

After apply, verify the source `.env` has `rzp_test_...` credentials, then from the repo root run:

```powershell
./scripts/sync-staging-secrets.ps1
```

The script uploads only `OPS_TOKEN` and the three Razorpay TEST-mode values. It ignores AWS keys and `DATABASE_URL`, does not display values, and refuses a non-TEST Razorpay key ID. Do not add `.env` to Git. If any value is absent, set it in Secrets Manager instead of pasting it into chat.

The GitHub deploy role describes only these five secret entries so each deploy can inject their ARNs into the ECS task definition. The ECS execution role reads only the application secrets. The backend task role uses temporary ECS credentials for S3; do not configure static S3 keys.

## Database migrations and deployment

The deploy workflow builds the same image for the backend and migration task, runs the repeatable migration task before updating the service, waits for the service to stabilize, then checks `/health`, `/ready`, and the machine receiver with one simulator punch. Migration preserves the app password after its first initialization. The task definitions retain their roles, env settings and secret references on later image updates.

Repository variables: `AWS_ROLE_ARN` from `terraform output -raw github_deploy_role_arn`; `AWS_REGION=ap-southeast-2`; `STORAGE_LIMIT_BYTES=52428800`; `JOB_MAX_ATTEMPTS=5`; and optional `MACHINE_DEBUG_LOG=1` for short-lived synthetic request diagnostics (defaults to `0`). Turn debug logging off when troubleshooting is complete. The AWS role uses GitHub OIDC and stores no long-lived AWS keys in GitHub.

The current ALB exposes HTTP only. Add an HTTPS listener after a DNS domain is selected and an ACM certificate for that domain is issued in `ap-southeast-2`; neither has been supplied yet.

`/ready` performs `SELECT 1` and returns 503 if the database cannot be reached. `/health` remains a process-only health check. PostgreSQL 16.16 uses RDS TLS; the image retrieves the official RDS CA bundle during build and verifies the database certificate.

## Operations

The backend starts `startJobWorker` from `src/index.ts`. Failed jobs are inspected and replayed through ops-token-protected routes. Video upload and signed playback require the ops token; S3 requests use the ECS task role and are limited by the 50 MiB application quota. The database tables store the quota counter and experiment records.

After deploy, `scripts/staging-db-report.ps1` runs a one-off container with the app's injected database URL and prints only synthetic attendance, storage, jobs, and optionally one payment row count. For the machine outage test, `scripts/fake-machine-outage-proxy.mjs` returns a one-time HTTP 500 locally and forwards the retry; it avoids stopping the shared staging service.

Pause Fargate with `desired_count = 0` only after reviewing the plan. The ALB, RDS instance, Secrets Manager entries, and S3 bucket continue to incur charges. Deletion protection and `prevent_destroy` protect the database; the bucket is not force-destroyed.


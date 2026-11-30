# Staging (AWS, Mumbai `ap-south-1`)

What it creates: ECR image registry, ECS Fargate service (1 small container), application load balancer whose
health check is `GET /health`, CloudWatch logs (14 days), a GitHub-only deploy role (no stored AWS keys),
and **budget alerts** (emails at 50 / 80 / 100 % of actual spend and when 100 % is *forecast*).
No database yet: the empty backend's `/health` does not need one.

## One-time setup

```bash
cd infra/staging
cp terraform.tfvars.example terraform.tfvars     # edit github_repo + budget_emails
terraform init
terraform apply
```

Then in GitHub → Settings → Secrets and variables → Actions → **Variables**, add:

* `AWS_ROLE_ARN` = output `github_deploy_role_arn`
* `AWS_REGION` = `ap-south-1` (optional, this is the default)

Push to `main`. The pipeline builds, tests, pushes the image, deploys, waits for a stable service and curls
`http://<alb>/health`, which must answer `{"status":"running"}`. The URL is the `health_check_url` output.
Confirm the budget emails by clicking nothing – AWS Budgets emails need no confirmation, but check spam.

## Cost notes

Roughly: ALB ≈ $18–20/month + Fargate 0.25 vCPU ≈ $9/month + small logs/ECR → about $30/month running
24×7. The default budget is $30 – change `monthly_budget_usd`. Pause staging with `desired_count = 0`
(the load balancer still bills). `terraform destroy` removes everything.

## Notes

* **HTTPS / TLS (Required):** The ALB terminates TLS on port `443` using an ACM certificate (`acm_certificate_arn`) and `ELBSecurityPolicy-TLS13-1-2-2021-06`, and redirects all HTTP port `80` traffic to HTTPS (`301`). The backend security group accepts port `3000` **only** from `aws_security_group.alb`.
* **ACM Certificate & DNS Setup (One-Time Prerequisites):**
  1. In **AWS Certificate Manager (ACM)** in the staging region (`ap-south-1`), request a public certificate for your staging domain (e.g., `staging.crm.example.com`) using **DNS validation**.
  2. Create the validation CNAME record provided by ACM in your DNS provider (Route 53 or external DNS) and wait until the certificate status is **`ISSUED`**.
  3. Set `acm_certificate_arn` and `auth_allowed_origins = ["https://staging.crm.example.com"]` (explicit HTTPS origin, no wildcards) in `infra/staging/terraform.tfvars`, then run `terraform apply` (if `aws_ecs_task_definition.backend` already exists, include `-replace='aws_ecs_task_definition.backend'` once so `NODE_ENV=production` and `AUTH_ALLOWED_ORIGINS` are applied).
  4. Create the application DNS record pointing `staging.crm.example.com` to the ALB:
     - **Route 53:** Create an `A` (Alias) record targeting Terraform outputs `alb_dns_name` and `alb_zone_id`.
     - **External DNS:** Create a `CNAME` record targeting Terraform output `alb_dns_name`.
  5. Set the GitHub repository variable `STAGING_BASE_URL` = `https://staging.crm.example.com` so the post-deploy CI check verifies `GET https://staging.crm.example.com/health` over HTTPS.
* The first deploy is the first time a real image exists; until then ECS shows failing tasks – expected.
* Move Terraform state to an S3 bucket before more than one person applies.
* If the AWS account already has a GitHub OIDC provider, set `create_github_oidc_provider = false`.

## Staging Database Migrations

The `deploy-staging` job in `.github/workflows/ci.yml` executes numbered SQL migrations (`db/migrations/001_*.sql`, `002_*.sql`, `003_*.sql`, ...) in a dedicated one-off ECS Fargate task **before** updating the backend service.

### Deployment Sequence

1. **`build` job** runs lint, typecheck, schema + numbered migrations + seed on ephemeral CI Postgres (`crm_test`), all automated tests (`npm run test:all` and `npm run test:isolation`), TypeScript build, and Docker image build.
2. **`deploy-staging` job** (only on pushes to `main` when `vars.AWS_ROLE_ARN` is set):
   1. Authenticates to AWS via GitHub OIDC (`AWS_ROLE_ARN`, no static AWS keys).
   2. Builds and pushes the image (containing `dist/`, `public/`, `scripts/run-migrations.mjs`, and `db/migrations/`) to ECR.
   3. Registers a new `${NAME}-backend` task definition revision with the new image.
   4. Registers a new `${NAME}-migrate` task definition revision with the same image and command `["node", "scripts/run-migrations.mjs"]`.
   5. Reads `networkConfiguration` from the live `${NAME}-backend` ECS service and runs **one** Fargate task (`count: 1`) using `${NAME}-migrate`.
   6. Waits for the migration task to stop (`aws ecs wait tasks-stopped`) and inspects the `migrate` container's `exitCode`.
   7. Aborts immediately if `exitCode != 0` (or `null`, e.g., image pull or secret fetch failure) — **before** `aws ecs update-service` runs.
   8. Only after exit code `0`: updates `${NAME}-backend`, waits for service stability, and runs the `/health` check.

### Required GitHub Variables & AWS Secrets

- **GitHub Repository Variables** (existing — no new GitHub secrets required):
  - `AWS_ROLE_ARN`: Terraform output `github_deploy_role_arn` (OIDC deploy role).
  - `AWS_REGION`: optional, defaults to `ap-south-1`.
  - `STAGING_NAME`: optional, defaults to `crm-staging`.
- **AWS Secrets Manager / SSM Parameter Store (for staging PostgreSQL):**
  - Store the runtime application connection string (`DATABASE_URL`, using `app_user`) and the migration connection string (`MIGRATION_DATABASE_URL`, using the DDL/owner DB user) as **two separate secrets** in AWS Secrets Manager or SSM Parameter Store.
  - Set both `application_db_secret_arn` and `migration_db_secret_arn` in `infra/staging/terraform.tfvars` (and optionally `application_db_secret_kms_key_arn` / `migration_db_secret_kms_key_arn` if encrypted with customer-managed KMS keys), then run `terraform apply`.
  - Terraform provisions `aws_ecs_task_definition.migrate[0]` and `aws_iam_role.migrate_task_execution[0]` **only** when `migration_db_secret_arn` is set, and attaches `DATABASE_URL` to `aws_ecs_task_definition.backend` when `application_db_secret_arn` is set.
  - **Changing secret ARNs later:** Because both `backend` and `migrate` task definitions use `lifecycle { ignore_changes = [container_definitions] }` so CI owns image tags without Terraform drift, attaching or rotating to a *different* secret ARN requires `terraform apply -replace='aws_ecs_task_definition.backend'` or `terraform apply -replace='aws_ecs_task_definition.migrate[0]'`. Rotating a secret *value* in place (same ARN) requires no Terraform change.
  - GitHub Actions fails closed if either `DATABASE_URL` (on `${NAME}-backend`) or `MIGRATION_DATABASE_URL` (on `${NAME}-migrate`) is missing from the current task definition before registering a new revision.

### Staging Database Infrastructure Contract (Externally Managed RDS)

Staging PostgreSQL is intentionally **externally managed** (not created by `infra/staging/main.tf`) so `terraform destroy` on the stateless ECS stack cannot accidentally delete staging data.

| Responsibility | Owner | Details |
|---|---|---|
| Provision Amazon RDS PostgreSQL 16 instance | Infrastructure operator | Same VPC as ECS (`default` VPC), port `5432`, explicit DB name (e.g., `crm_staging`), non-publicly accessible recommended. |
| DB Security Group ingress | Infrastructure operator | Allow inbound TCP `5432` from `aws_security_group.backend` (`${var.name}-backend`). Both backend and migration tasks use this security group. |
| One-time schema bootstrap & role preflight | Infrastructure operator | Run `node scripts/bootstrap-staging-db.mjs` once from a private session. Creates `app_user` with strong password + `whatsapp_lookup_executor` membership for migration principal. |
| Secrets Manager / SSM secrets | Infrastructure operator | Create two distinct secrets: `DATABASE_URL` (`app_user`) and `MIGRATION_DATABASE_URL` (DDL/master user). Same endpoint/DB name, different credentials. |
| ECS task definitions, IAM roles, secret bindings | Terraform (`infra/staging/`) | Creates `task_execution` (reads only `application_db_secret_arn`), `migrate_task_execution` (reads only `migration_db_secret_arn`), and `github_deploy` (reads neither). |
| Image builds, one-off migrations, rolling ECS deploy | GitHub Actions (`ci.yml`) | Runs `${NAME}-migrate` to completion (`exitCode == 0`) before updating `${NAME}-backend`. |

### Required AWS IAM Permissions

Managed in `infra/staging/main.tf`:
- **GitHub deploy role (`${NAME}-github-deploy`):**
  - Existing ECR push, `ecs:DescribeTaskDefinition`, `ecs:RegisterTaskDefinition`, `ecs:UpdateService`, `ecs:DescribeServices`, `elasticloadbalancing:DescribeLoadBalancers`.
  - `ecs:RunTask` scoped to `task-definition/${NAME}-migrate:*` with an `ArnEquals` condition on `ecs:cluster = aws_ecs_cluster.this.arn`.
  - `ecs:DescribeTasks` scoped to `task/${NAME}/*`.
  - `iam:PassRole` on `task_execution`, `task`, and (when configured) `migrate_task_execution`.
  - Has **zero** `secretsmanager:*`, `ssm:*`, or `kms:*` permissions.
- **Backend execution role (`${NAME}-task-execution`):**
  - `AmazonECSTaskExecutionRolePolicy` (ECR pull + CloudWatch logs).
  - When `application_db_secret_arn` is set: least-privilege `secretsmanager:GetSecretValue` (or `ssm:GetParameters` / `ssm:GetParameter`) scoped strictly to `application_db_secret_arn`, plus optional `kms:Decrypt` on `application_db_secret_kms_key_arn` (no access to `MIGRATION_DATABASE_URL`).
- **Dedicated migration execution role (`${NAME}-migrate-task-execution`):**
  - `AmazonECSTaskExecutionRolePolicy` (ECR pull + CloudWatch logs).
  - Least-privilege `secretsmanager:GetSecretValue` (or `ssm:GetParameters` / `ssm:GetParameter`) scoped strictly to `migration_db_secret_arn`.
  - Optional `kms:Decrypt` scoped strictly to `migration_db_secret_kms_key_arn` when a customer-managed KMS key is configured. (When using a CMK, the KMS key policy must also allow the corresponding execution role to call `kms:Decrypt`.)

### Safe One-Time Staging Database Bootstrap & RDS Preflight

Numbered migrations (`001`, `002`, `003`) **cannot** initialize an empty PostgreSQL database because they depend on `pgcrypto`, `public.institutes`, and `app_user` from `db/schema.sql`.

Before the first staging deployment:
1. Provision staging Amazon RDS PostgreSQL 16 in the staging VPC (inbound TCP `5432` from `aws_security_group.backend`).
2. From a private/bastion session with network access to staging RDS, run the one-time bootstrap script (passing secrets via environment variables only — never CLI arguments, never `change_me`, and never running `db/seed.sql`):
   ```bash
   export MIGRATION_DATABASE_URL="postgres://<rds_master_user>:<rds_master_password>@<rds_host>:5432/<staging_db_name>"
   export STAGING_APP_USER_PASSWORD="<strong-random-password-at-least-16-chars>"
   export STAGING_AUTH_APP_USER_PASSWORD="<distinct-strong-random-password-at-least-16-chars>"
   node scripts/bootstrap-staging-db.mjs
   unset MIGRATION_DATABASE_URL STAGING_APP_USER_PASSWORD STAGING_AUTH_APP_USER_PASSWORD
   ```
   This applies `db/schema.sql`, rotates `app_user`'s password and sets a distinct password for `auth_app_user` without logging either, grants `CONNECT` on the target database, creates `whatsapp_lookup_executor` and `auth_executor` (`NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT`), and grants membership **only** to the migration principal (`CURRENT_USER`, never `app_user` or `auth_app_user`).
3. Store `MIGRATION_DATABASE_URL`, `DATABASE_URL` (`app_user`), `AUTH_DATABASE_URL` (`auth_app_user`), and `AUTH_JWT_SECRET` as separate secrets in AWS Secrets Manager (or SSM Parameter Store). Set `application_db_secret_arn`, `auth_db_secret_arn`, `auth_jwt_secret_arn`, and `migration_db_secret_arn` in `infra/staging/terraform.tfvars`.
4. Set `migration_db_secret_arn` (and `migration_db_secret_kms_key_arn` if using a CMK) in `infra/staging/terraform.tfvars` and run `terraform init && terraform validate && terraform plan && terraform apply`.
5. **Verify directly on Amazon RDS PostgreSQL:** Confirm the role membership preflight query succeeds (`pg_has_role(current_user, 'whatsapp_lookup_executor', 'MEMBER') = true` and `pg_has_role('app_user', 'whatsapp_lookup_executor', 'MEMBER') = false`) and that the first `deploy-staging` run applies `001`–`003` cleanly with exit code `0`.

### ECS Networking Requirements

- The one-off migration task inherits the exact `awsvpcConfiguration` (VPC subnets, security groups, and `assignPublicIp`) of `${NAME}-backend`.
- The staging PostgreSQL security group must allow inbound TCP `5432` from `${NAME}-backend` (`aws_security_group.backend`).
- Application replicas never run migrations on startup, preventing concurrent migration races across tasks. Additionally, `scripts/run-migrations.mjs` acquires PostgreSQL session advisory lock `804212` before checking `public.schema_migrations` and releases it in `finally`.

### Failure Behavior & Safe Investigation

- If a migration fails (SQL error, missing secret, DB unreachable), `scripts/run-migrations.mjs` rolls back the failed migration's transaction, releases the advisory lock, redacts any PostgreSQL URLs from error output, and exits with status `1`.
- GitHub Actions detects `exitCode != 0` (or `null`), prints the task ARN, `stopCode`, `exitCode`, and `stoppedReason` (never credentials), and exits non-zero. `${NAME}-backend` continues serving the previous stable revision.
- Rerunning the deployment after fixing the issue is safe: `public.schema_migrations` tracks already-applied files so only pending migrations execute.
- **Investigating a failed migration safely:** Open CloudWatch Log Group `/ecs/crm-staging-backend` and inspect the log stream under prefix `migrate/` matching the failed task ID printed in GitHub Actions. Do not run `dev:reset` or drop staging volumes.

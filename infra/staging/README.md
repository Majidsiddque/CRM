# Staging (AWS, Sydney `ap-southeast-2`)

What it creates: ECR image registry, ECS Fargate service (1 small container), HTTPS Application Load Balancer (`443` TLS 1.3 + `80` -> `443` `301` redirect) with `GET /health` and `GET /ready`, private RDS PostgreSQL 16 (`crm-staging-postgres`), private S3 video bucket (`crm-staging-<account>-videos`), Secrets Manager secret containers (`database-url`, `auth-database-url`, `auth-jwt-secret`, `ops-token`, `razorpay-*`), CloudWatch logs (14 days), a GitHub OIDC deploy role (no stored AWS keys), a dedicated one-off DB migration task (`${var.name}-db-migrate`), and AWS Budgets alerts.

## State Backend Note

`infra/staging/versions.tf` currently uses local Terraform state (no remote S3 backend yet). Confirm you have the existing `ap-southeast-2` state file (or migrate it to an S3 backend) **before** running `terraform plan` or `terraform apply`, so existing RDS, S3, and ECS resources are preserved in place without replacement.

## HTTPS / ACM Prerequisites

1. Request a public ACM certificate in `ap-southeast-2` for your staging domain (e.g., `staging.crm.example.com`) using DNS validation and wait until status is `ISSUED`.
2. Set `acm_certificate_arn` and `auth_allowed_origins = ["https://staging.crm.example.com"]` (explicit HTTPS origin, no wildcards) in `infra/staging/terraform.tfvars`.
3. Point your staging domain DNS record to Terraform outputs `alb_dns_name` / `alb_zone_id`.
4. Set GitHub repository variables `AWS_ROLE_ARN` (from `github_deploy_role_arn`), `AWS_REGION = ap-southeast-2`, and `STAGING_BASE_URL = https://staging.crm.example.com`.

## Unified Staging Database Migration Workflow

The `deploy-staging` job in `.github/workflows/ci.yml` executes `node dist/migrate-staging.js` inside the one-off `${NAME}-db-migrate` ECS Fargate task **before** updating `${NAME}-backend`:
1. Connects to private RDS over TLS (`/app/rds-global-bundle.pem`) using the AWS-managed RDS master secret.
2. Acquires PostgreSQL advisory lock `804212`.
3. Applies baseline `db/schema.sql` (without hardcoded local `change_me`), prepares `whatsapp_lookup_executor`, `auth_executor`, and `auth_app_user`.
4. Generates and stores distinct `DATABASE_URL` (`app_user`) and `AUTH_DATABASE_URL` (`auth_app_user`) secrets in Secrets Manager **once** (leaves existing `AWSCURRENT` credentials untouched on subsequent deploys).
5. Applies numbered migrations `db/migrations/001`–`008`+ in ascending order inside per-migration transactions tracked in `public.schema_migrations`.
6. Verifies runtime role isolation invariants and aborts deployment if exit code != `0`.

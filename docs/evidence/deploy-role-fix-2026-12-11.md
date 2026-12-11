# GitHub deploy role permission fix — 11 December 2026

**Problem:** the `deploy-staging` job failed at "Check infrastructure exists" with
`AccessDeniedException ... no identity-based policy allows the ecs:DescribeClusters action`
(run 48585075994). Terraform already declares this permission (`infra/staging/main.tf`,
`data.aws_iam_policy_document.github_deploy`), but it had never been applied.

**Why not `terraform apply`:** a plan targeted at `aws_iam_role_policy.github_deploy` pulled in
dependencies, including **replacing the ALB security group** and creating HTTPS/auth resources that
need a real certificate ARN. That plan was discarded unapplied.

**Change made:** added the single action `ecs:DescribeClusters` to the existing Terraform-managed
inline policy `terraform-20261126120505067300000003` on role `crm-staging-github-deploy`
(same statement as `ecs:RegisterTaskDefinition`). This matches the Terraform configuration, so a
later full apply will not conflict.

**Verification:** reran the failed deploy job. "Check infrastructure exists" now passes. The job
stops at "Register new task definition revision" because the secrets
`crm-staging/auth-database-url` and `crm-staging/auth-jwt-secret` do not exist yet. Those are
created by the full Terraform apply, which needs an issued ACM certificate and `auth_allowed_origins`.
The running ECS service was not modified.

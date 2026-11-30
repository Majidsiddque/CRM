# Staging infrastructure plan review

The saved Terraform plan for `infra/staging` was generated after `aws sts get-caller-identity` succeeded for the signed-in account. Its JSON summary reported 25 resources to create, 3 to update, and no resources to destroy or replace.

The additions include a private, encrypted, single-AZ PostgreSQL RDS instance (`db.t4g.micro`, 20 GiB gp3), private subnets and routing, a private S3 video bucket with public access blocked and lifecycle cleanup, narrowly scoped ECS task roles and policies, Secrets Manager entries, and a one-off migration task definition. The updates wire the application and deployment roles into those resources.

This adds ongoing AWS charges. The existing $30 monthly budget is an alert threshold, not a spending cap; the actual additional cost has not been measured. No infrastructure has been applied, and no secrets have been uploaded.

Before apply, regenerate and review the plan. On the latest review attempt, `terraform show -json staging.plan` failed because the locally installed AWS provider did not respond to Terraform's schema request. The previously generated plan file remains local and ignored by Git. Do not apply until a fresh plan can be displayed and reviewed.

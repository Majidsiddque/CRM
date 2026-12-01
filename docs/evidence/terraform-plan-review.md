# Staging infrastructure plan review

The staging plan was regenerated after `aws sts get-caller-identity` succeeded for AWS account `<AWS_ACCOUNT_ID>`. Terraform reported 25 resources to create, 3 to update, and no resources to destroy or replace. `terraform show -json staging.plan` confirmed the resource actions.

The additions include a private, encrypted, single-AZ PostgreSQL RDS instance (`db.t4g.micro`, 20 GiB gp3), private subnets and routing, a private S3 video bucket with public access blocked and lifecycle cleanup, scoped ECS task policies, Secrets Manager entries, and a one-off migration task definition. The three in-place updates are `aws_iam_role.task`, `aws_iam_role.task_execution`, and `aws_iam_role_policy.github_deploy`.

This adds ongoing AWS charges. The existing $30 monthly budget is an alert threshold, not a spending cap; the actual additional cost has not been measured. The plan creates secret metadata only; no secret values have been uploaded. No infrastructure has been applied.

The plan file is local and ignored by Git. Apply has not been run. Review these changes before authorizing an apply.

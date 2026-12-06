# Staging infrastructure and access review — 6 December 2026

## HTTPS configuration

Read-only inspection confirms `infra/staging/main.tf` already defines:

- an HTTP listener on port 80 that redirects requests to HTTPS on 443;
- an HTTPS listener on port 443 using `var.acm_certificate_arn` and `var.alb_ssl_policy`;
- ALB security group ingress for ports 80 and 443.

The README requires an issued ACM certificate in `ap-southeast-2`, an explicit HTTPS origin, and DNS pointing the staging domain at the ALB.

## Existing plan summary (not freshly generated)

The saved `infra/staging/staging.plan` was inspected with `terraform show -json`; output was filtered to resource addresses and actions only. It proposes:

```text
aws_lb.backend: update
aws_ecs_service.backend: update
aws_ecs_task_definition.database_migration: delete,create
aws_iam_role_policy.github_deploy: update
Other listed resources: no-op
```

This is an existing saved plan, not a fresh 6 December plan. It includes changes beyond HTTPS. It was not applied. **Do not use it for approval or apply.** A current plan could not be refreshed because the AWS STS endpoint was unreachable. The exact fresh plan and its cost/resource impacts remain to be generated and reviewed once access is restored.

## Current staging and GitHub access

```text
aws sts get-caller-identity --output json
aws: [ERROR]: Could not connect to the endpoint URL: "https://sts.ap-southeast-2.amazonaws.com/"

gh api repos/Majidsiddque/CRM/branches/main/protection
To get started with GitHub CLI, please run: gh auth login
```

No AWS resource or GitHub protection setting was changed. The 1 December branch-protection evidence is historical; today’s check could not authenticate. No branch, commit, push, or PR was created.


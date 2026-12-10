# Deploy-Staging Skip Analysis - 2026-12-06

## Run Details
- Run ID: 47668812831
- Job: deploy-staging
- Overall Status: success (green)
- Duration: ~34 seconds

## What Happened

The "Check infrastructure exists" step ran these checks:
1. `aws ecs describe-clusters --clusters crm-staging` - check if cluster is ACTIVE
2. `aws secretsmanager describe-secret --secret-id crm-staging/database-url` - check if secret exists

**Result**: One or both checks failed (likely the ECS cluster check), causing:
```
::warning::Infrastructure not found. Skipping deployment. Please apply Terraform first: cd infra/staging && terraform apply
skip_deployment=true
exit 0
```

## Why It Showed Green

The script explicitly uses `exit 0` when infrastructure is not found, so the job succeeds without deploying. All subsequent steps have `if: steps.check_infra.outputs.skip_deployment != 'true'` and are skipped.

## Root Cause

The infrastructure was not provisioned yet - Terraform needs to be applied first to create:
- ECS cluster: crm-staging
- Secrets in Secrets Manager
- Task definitions
- ALB and other resources

## Fix Required

Change the exit behavior so the job fails when infrastructure is missing, forcing the team to apply Terraform before the deploy can succeed.

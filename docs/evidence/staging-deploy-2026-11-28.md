# Staging deployment verification — 28 November 2026

Verification time: 2026-11-28 19:29 IST (Asia/Kolkata).

## CI deploy

GitHub Actions latest run: `46133423210`, commit `2acb24fc5a7d271899b25488f6e2c8d995f62c50`, status `completed`, conclusion `success`. Jobs: `build: success`, `deploy-staging: success`.

## AWS service and health

Commands run:

```powershell
aws sts get-caller-identity
aws ecs describe-services --cluster crm-staging --services crm-staging-backend --region ap-southeast-2 --query "services[0].{status:status,desired:desiredCount,running:runningCount,taskDefinition:taskDefinition,rollout:deployments[0].rolloutState}" --output json
aws ecs describe-task-definition --task-definition crm-staging-backend --region ap-southeast-2 --query "taskDefinition.containerDefinitions[0].image" --output text
Invoke-RestMethod -Uri 'http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com/health'
```

Observed identity account: `355437694136`. Service: `ACTIVE`, desired/running `1/1`, task definition `crm-staging-backend:14`, rollout `COMPLETED`. Image: `355437694136.dkr.ecr.ap-southeast-2.amazonaws.com/crm-staging-backend:2acb24fc5a7d271899b25488f6e2c8d995f62c50-1`. Health response: `{"status":"running"}`.

## Limits of this verification

This verifies CI deployment and the health endpoint only. It does not verify a database-backed punch, storage, failed-job, or payment flow. Terraform state contains the ECS, ALB, ECR, IAM, log group, and budget resources; no database or object-storage resource. The real feature experiments remain blocked until suitable staging services/configuration and payment credentials are available.

No credentials or secret values are recorded here.

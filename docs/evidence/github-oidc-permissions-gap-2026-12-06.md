# GitHub OIDC Role Permissions Gap - 2026-12-06

## Role: crm-staging-github-deploy

### Trust Policy: ✅ Correct
```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "Federated": "arn:aws:iam::355437694136:oidc-provider/token.actions.githubusercontent.com"
    },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:sub": [
          "repo:Majidsiddque/CRM:ref:refs/heads/main"
        ],
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
      }
    }
  }]
}
```

### Current Permissions
The role has these ECS permissions:
- ✅ `ecs:RegisterTaskDefinition` (resource: *)
- ✅ `ecs:DescribeTaskDefinition` (resource: *)
- ✅ `ecs:UpdateService` (resource: specific service)
- ✅ `ecs:DescribeServices` (resource: specific service)
- ✅ `ecs:RunTask` (resource: specific task definition)
- ✅ `ecs:DescribeTasks` (resource: tasks in cluster)

For Secrets Manager:
- ✅ `secretsmanager:DescribeSecret` (resource: 5 specific secrets - database-url, ops-token, razorpay x3)

### MISSING Permissions

The workflow's "Check infrastructure exists" step runs:
```bash
aws ecs describe-clusters --clusters "${NAME}"
```

This requires:
- ❌ **`ecs:DescribeClusters`** - NOT GRANTED

**Result**: The command fails (non-zero exit code), causing the infrastructure check to fail and skip deployment, even though the cluster exists.

### Why It Matters

The GitHub Actions workflow checks:
```bash
aws ecs describe-clusters --clusters "${NAME}" --query 'clusters[0].status' --output text 2>/dev/null | grep -q "ACTIVE"
CLUSTER_EXISTS=$?

aws secretsmanager describe-secret --secret-id "${NAME}/database-url" &>/dev/null
DB_SECRET_EXISTS=$?

if [ $CLUSTER_EXISTS -ne 0 ] || [ $DB_SECRET_EXISTS -ne 0 ]; then
  # Skip deployment
fi
```

Currently:
1. `ecs describe-clusters` fails → `CLUSTER_EXISTS != 0`
2. Skip deployment even though cluster exists

### Additional Missing Secrets

The secrets check only covers `database-url`, but the new deployment needs:
- ❌ `crm-staging/auth-database-url` - NOT in policy
- ❌ `crm-staging/auth-jwt-secret` - NOT in policy  
- ❌ `crm-staging/attendance-device-token` - NOT in policy

These secrets don't exist yet (Terraform will create them), but once created, the GitHub role won't be able to describe them.

## Solution

Terraform needs to update the GitHub deploy role policy to include:

1. Add `ecs:DescribeClusters` permission
2. Add the new secrets to `secretsmanager:DescribeSecret` resource list:
   - `crm-staging/auth-database-url-*`
   - `crm-staging/auth-jwt-secret-*`
   - `crm-staging/attendance-device-token-*`

This should happen automatically when Terraform plan/apply is run with the updated main.tf.

## Impact

**Current**: Deploy silently skips even though infrastructure exists
**After PR #8**: Deploy will fail red, but still won't fix the root cause
**After Terraform apply**: Policy updated, deploy checks will pass, deployment proceeds

## Verification After Terraform Apply

After Terraform creates the new secrets and updates the IAM policy:
```bash
# From GitHub Actions with OIDC role
aws ecs describe-clusters --clusters crm-staging
# Should succeed and return ACTIVE

aws secretsmanager describe-secret --secret-id crm-staging/attendance-device-token
# Should succeed
```

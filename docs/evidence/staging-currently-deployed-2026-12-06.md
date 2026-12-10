# Staging Currently Deployed - 2026-12-06

## Discovery: Infrastructure Already Exists and Is Running

Contrary to the GitHub Actions check, the staging infrastructure **does exist** and is **currently running**.

### ECS Cluster: ✅ ACTIVE
```
Cluster: crm-staging
Status: ACTIVE
Running tasks: 1
Active services: 1
```

### ECS Service: ✅ ACTIVE
```
Service: crm-staging-backend
Status: ACTIVE
Running count: 1
Desired count: 1
Task definition: arn:aws:ecs:ap-southeast-2:355437694136:task-definition/crm-staging-backend:21
Last deployment: 2026-12-01T11:02:44 (5 days ago)
```

### Load Balancer: ✅ ACTIVE
```
Name: crm-staging-alb
DNS: crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com
Scheme: internet-facing
State: active
```

### Health Check: ✅ RESPONDING
```
GET http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com/health
Status: 200 OK
Body: {"status":"running"}
```

## Why GitHub Actions Failed the Check

The GitHub Actions "Check infrastructure exists" step uses:
```bash
aws ecs describe-clusters --clusters "${NAME}" --query 'clusters[0].status' --output text 2>/dev/null | grep -q "ACTIVE"
```

This command **works correctly** - the cluster is ACTIVE. So the check should have passed.

**Hypothesis**: The GitHub Actions OIDC role may not have permission to call `ecs:DescribeClusters` or `secretsmanager:DescribeSecret`, causing the commands to fail silently (exit code != 0) even though the resources exist.

## Current Deployment State

### What's Running
- Task definition revision: 21 (from Dec 1)
- Image tag: c04cb5d1283ced9e6f91c76dcc8a777c2d5ac490-1 (old commit)
- Running on port 3000 behind HTTP ALB

### What's Missing from Current Deployment
Based on known facts:
1. ❌ No HTTPS listener (only HTTP:80)
2. ❌ NODE_ENV not set to production
3. ❌ Missing secrets:
   - ATTENDANCE_DEVICE_TOKEN
   - AUTH_DATABASE_URL  
   - AUTH_JWT_SECRET
4. ❌ Old code (Dec 1 commit, not latest main)

### Security Issue Confirmed
Previous testing (from known facts) showed:
- Unauthenticated upload with `--no-token` returned HTTP 200
- This means ATTENDANCE_DEVICE_TOKEN is not configured
- The receiver should reject unauthenticated requests

## Terraform Plan Impact

Since infrastructure already exists, Terraform plan will likely show:
- **Modifications** to existing resources (not creates)
- Adding HTTPS listener (requires ACM certificate)
- Updating task definitions with new secrets and NODE_ENV
- Possibly updating security groups, IAM policies

**Risk**: Some changes may require resource replacement (downtime)

## Implications

### For GitHub Actions Deploy
1. The infrastructure check is **incorrectly failing** even though resources exist
2. Likely cause: IAM permissions issue on the GitHub OIDC role
3. The workflow fix (PR #8) will make this visible as a **red failure** instead of silent skip
4. Need to verify IAM permissions for GitHub deploy role

### For Terraform Apply
1. Must be very careful - resources already exist and are serving traffic
2. Need to review plan for any **replace** actions (would cause downtime)
3. Adding HTTPS listener should be safe (adds new listener, keeps HTTP)
4. Updating task definition and service will cause brief rolling deployment

### For Security
1. Current deployment is **insecure** - accepting unauthenticated attendance uploads
2. Must set ATTENDANCE_DEVICE_TOKEN after Terraform creates the secret
3. Must deploy new code with secrets configured

## Recommended Actions

1. ✅ **Check GitHub OIDC role permissions** - verify it can call ecs:DescribeClusters
2. ⏳ **Get ACM certificate** - still blocking Terraform updates
3. ⏳ **Plan Terraform carefully** - review for destructive changes
4. ⏳ **Test new deployment** - verify security fixes work

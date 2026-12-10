# What Can Be Tested Right Now - 2026-12-06

## Current Deployment Info
- **ALB DNS**: crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com
- **Protocol**: HTTP only (no HTTPS)
- **Code Version**: Dec 1, 2026 (old, pre-auth changes)
- **Task Definition**: revision 21
- **Status**: Running, responding to requests

## ✅ Safe to Test Now

### Health Endpoints
```powershell
# Health check
Invoke-RestMethod -Uri "http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com/health"
# Expected: {"status":"running"}

# Ready check
Invoke-RestMethod -Uri "http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com/ready"
# Expected: {"status":"ready","database":"available","timestamp":"..."}
```

### Database Connectivity
The backend can connect to RDS. The /ready endpoint proves this.

### CloudWatch Logs
```powershell
# Tail current logs
aws logs tail /ecs/crm-staging-backend --follow --region ap-southeast-2

# Get recent errors
aws logs tail /ecs/crm-staging-backend --since 1h --filter-pattern "ERROR" --region ap-southeast-2
```

### ECS Task Status
```powershell
# List running tasks
aws ecs list-tasks --cluster crm-staging --service-name crm-staging-backend --region ap-southeast-2

# Describe task
aws ecs describe-tasks --cluster crm-staging --tasks TASK-ARN --region ap-southeast-2
```

### S3 Bucket Contents
```powershell
# List objects in videos bucket
$accountId = (aws sts get-caller-identity --query Account --output text)
aws s3 ls "s3://crm-staging-${accountId}-videos/" --recursive --region ap-southeast-2
```

### Secrets Verification
```powershell
# Check which secrets exist (no values shown)
aws secretsmanager list-secrets --region ap-southeast-2 --query 'SecretList[?starts_with(Name, `crm-staging/`)].[Name]' --output table

# Check secret length (not value)
aws secretsmanager get-secret-value --secret-id crm-staging/attendance-device-token --region ap-southeast-2 --query 'length(SecretString)'
```

### Current Task Definition
```powershell
# Get current task definition
aws ecs describe-task-definition --task-definition crm-staging-backend:21 --region ap-southeast-2 > task-def-current.json

# Check environment variables (safe to view)
aws ecs describe-task-definition --task-definition crm-staging-backend:21 --query 'taskDefinition.containerDefinitions[0].environment' --region ap-southeast-2

# Check secrets configuration (ARNs only, not values)
aws ecs describe-task-definition --task-definition crm-staging-backend:21 --query 'taskDefinition.containerDefinitions[0].secrets' --region ap-southeast-2
```

## ⚠️ DO NOT Test (Would Create Bad Data)

### Attendance Uploads
**Why not**: Current deployment accepts unauthenticated requests (--no-token returns 200). This is the security bug we're fixing. Testing would create bad rows in the database.

**Wait until**: New deployment is live with ATTENDANCE_DEVICE_TOKEN configured in task definition.

### Payment Webhooks
**Why not**: Would create test payment records with old code that might not handle them correctly.

**Wait until**: New deployment with full auth setup.

### Ops Routes
**Why not**: OPS_TOKEN exists but may not be properly configured in current task definition.

**Wait until**: After Terraform apply and new deployment.

### Auth Endpoints (Login/Logout)
**Why not**: AUTH_DATABASE_URL and AUTH_JWT_SECRET don't exist yet. Auth endpoints likely don't work.

**Wait until**: After Terraform creates auth secrets and new deployment.

## 🔍 Useful Investigation Commands

### Check ALB Listeners
```powershell
# List listeners
aws elbv2 describe-listeners --load-balancer-arn (aws elbv2 describe-load-balancers --names crm-staging-alb --query 'LoadBalancers[0].LoadBalancerArn' --output text --region ap-southeast-2) --region ap-southeast-2

# Should show HTTP:80 only, no HTTPS:443 yet
```

### Check Security Groups
```powershell
# Get ALB security group
aws ec2 describe-security-groups --filters "Name=group-name,Values=crm-staging-alb*" --region ap-southeast-2

# Should show port 80 inbound, possibly 443 prepared but not used
```

### Check Database
```powershell
# Get RDS instance info
aws rds describe-db-instances --db-instance-identifier crm-staging-db --region ap-southeast-2 --query 'DBInstances[0].[DBInstanceStatus,Engine,EngineVersion,DBInstanceClass,AllocatedStorage]' --output table
```

### Check IAM Roles
```powershell
# List staging-related roles
aws iam list-roles --query 'Roles[?contains(RoleName, `crm-staging`)].RoleName' --output table --region ap-southeast-2

# Get GitHub deploy role permissions (we already saved this)
# See: docs/evidence/github-deploy-role-policy-2026-12-06.json
```

## 📊 What This Tells Us

### Working Correctly
- ✅ Container starts and stays running
- ✅ Database connection established
- ✅ Health checks passing
- ✅ Logs being written to CloudWatch
- ✅ ALB routing traffic to container

### Not Working / Not Configured
- ❌ HTTPS (no listener, no certificate)
- ❌ Authentication (secrets missing from task def)
- ❌ Security controls (accepts unauthenticated requests)
- ❌ Latest code (running old commit)

### Infrastructure Present
- ✅ All 53 Terraform resources exist
- ✅ ECS cluster, service, task definitions
- ✅ RDS database
- ✅ S3 bucket
- ✅ ALB with HTTP listener
- ✅ 6 secrets in Secrets Manager
- ✅ IAM roles and policies
- ✅ CloudWatch log group
- ✅ Security groups
- ✅ VPC subnets and routes

## 🎯 Key Verification Points

Before Terraform apply, verify:
1. ✅ Current task running and healthy (confirmed)
2. ✅ Database accessible (confirmed via /ready)
3. ✅ Logs streaming (can check with tail)
4. ✅ All Terraform resources in state (53 resources confirmed)

After Terraform apply, verify:
1. ⏳ HTTPS listener created
2. ⏳ New secrets exist (auth-database-url, auth-jwt-secret)
3. ⏳ Task definition updated (revision 22+)
4. ⏳ IAM policies updated (DescribeClusters added)

After new deployment, verify:
1. ⏳ Latest image tag (matches main commit)
2. ⏳ NODE_ENV=production
3. ⏳ All 8 secrets configured
4. ⏳ --no-token rejected (401/503)
5. ⏳ With token accepted (200)

## 🛠️ Troubleshooting Current State

### If Health Check Fails
```powershell
# Check task status
aws ecs describe-tasks --cluster crm-staging --tasks (aws ecs list-tasks --cluster crm-staging --service-name crm-staging-backend --query 'taskArns[0]' --output text --region ap-southeast-2) --region ap-southeast-2

# Check recent logs for errors
aws logs tail /ecs/crm-staging-backend --since 10m --region ap-southeast-2
```

### If Can't Connect to ALB
```powershell
# Verify ALB is active
aws elbv2 describe-load-balancers --names crm-staging-alb --query 'LoadBalancers[0].State' --region ap-southeast-2

# Check target health
aws elbv2 describe-target-health --target-group-arn (aws elbv2 describe-target-groups --names crm-staging-backend --query 'TargetGroups[0].TargetGroupArn' --output text --region ap-southeast-2) --region ap-southeast-2
```

### If Logs Show Database Errors
```powershell
# Check RDS status
aws rds describe-db-instances --db-instance-identifier crm-staging-db --query 'DBInstances[0].DBInstanceStatus' --output text --region ap-southeast-2

# Check security group allows connection
aws ec2 describe-security-groups --filters "Name=group-name,Values=crm-staging-database*" --region ap-southeast-2
```

## 📝 Testing Checklist After New Deployment

When new deployment is ready, test in this order:

1. ✅ Health endpoint (HTTP and HTTPS)
2. ✅ Ready endpoint (database connectivity)
3. ✅ HTTP→HTTPS redirect (if ALB configured for it)
4. ✅ Security: `--no-token` rejected
5. ✅ Security: with token accepted
6. ✅ Machine scenarios (5 tests)
7. ✅ Jobs failure and replay
8. ✅ Video upload, fetch, expiry, limit
9. ✅ Database report (no duplicates)
10. ✅ CloudWatch metrics

**All tests require new deployment with security fixes applied.**

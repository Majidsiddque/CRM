# Staging Deployment Guide
**CRM Application with Authentication & Messaging Integration**

## Prerequisites Checklist

Before starting deployment, ensure you have:

- [ ] AWS CLI installed and configured
- [ ] Terraform installed (v1.0+)
- [ ] GitHub repository access with admin rights
- [ ] AWS account with appropriate permissions
- [ ] ACM certificate created and **ISSUED** (not pending)
- [ ] Domain/subdomain pointed to ALB (after first deploy)
- [ ] All tests passing locally (see `TESTING.md` for the isolated test database setup)

---

## Phase 1: Generate Secrets

All secrets must be cryptographically random and stored in AWS Secrets Manager.

### 1.1 Generate Random Secrets

```bash
# Generate AUTH_JWT_SECRET (48 bytes)
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
# Example output: a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v2w3x4

# Generate OPS_TOKEN (32 bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
# Example output: x1y2z3a4b5c6d7e8f9g0h1i2j3k4l5m6n7o8p9q0r1s2

# Generate ATTENDANCE_DEVICE_TOKEN (32 bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
# Example output: p9q8r7s6t5u4v3w2x1y0z9a8b7c6d5e4f3g2h1i0j9k8

# Generate WHATSAPP_WEBHOOK_VERIFY_TOKEN (32 bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
# Example output: l7m6n5o4p3q2r1s0t9u8v7w6x5y4z3a2b1c0d9e8f7g6
```

**Save these values securely!** You'll need them for the next steps.

### 1.2 Store Secrets in AWS Secrets Manager

Replace `<value>` with the actual generated secrets:

```bash
# Set your staging name (must match Terraform variable)
export NAME="crm-staging"
export AWS_REGION="ap-southeast-2"  # Sydney, or your chosen region

# Store AUTH_JWT_SECRET
aws secretsmanager create-secret \
  --name "${NAME}/auth-jwt-secret" \
  --description "JWT signing secret for CRM authentication" \
  --secret-string "<your-generated-auth-jwt-secret>" \
  --region $AWS_REGION

# Store OPS_TOKEN
aws secretsmanager create-secret \
  --name "${NAME}/ops-token" \
  --description "Operations token for admin endpoints" \
  --secret-string "<your-generated-ops-token>" \
  --region $AWS_REGION

# Store ATTENDANCE_DEVICE_TOKEN
aws secretsmanager create-secret \
  --name "${NAME}/attendance-device-token" \
  --description "Authentication token for attendance devices" \
  --secret-string "<your-generated-attendance-device-token>" \
  --region $AWS_REGION

# Store WHATSAPP_WEBHOOK_VERIFY_TOKEN
aws secretsmanager create-secret \
  --name "${NAME}/whatsapp-webhook-verify-token" \
  --description "Meta WhatsApp webhook verification token" \
  --secret-string "<your-generated-whatsapp-verify-token>" \
  --region $AWS_REGION

# Store Razorpay secrets (use your Razorpay test credentials)
aws secretsmanager create-secret \
  --name "${NAME}/razorpay-key-id" \
  --description "Razorpay API Key ID (test mode)" \
  --secret-string "rzp_test_xxxxxxxxxxxxx" \
  --region $AWS_REGION

aws secretsmanager create-secret \
  --name "${NAME}/razorpay-key-secret" \
  --description "Razorpay API Key Secret (test mode)" \
  --secret-string "<your-razorpay-secret>" \
  --region $AWS_REGION

aws secretsmanager create-secret \
  --name "${NAME}/razorpay-webhook-secret" \
  --description "Razorpay webhook HMAC secret" \
  --secret-string "<your-razorpay-webhook-secret>" \
  --region $AWS_REGION
```

**Note:** Database secrets (`DATABASE_URL`, `AUTH_DATABASE_URL`) are created automatically by Terraform during RDS provisioning.

### 1.3 Verify Secrets Created

```bash
aws secretsmanager list-secrets \
  --region $AWS_REGION \
  --query "SecretList[?contains(Name, '${NAME}')].Name" \
  --output table
```

You should see:
- `crm-staging/auth-jwt-secret`
- `crm-staging/ops-token`
- `crm-staging/attendance-device-token`
- `crm-staging/whatsapp-webhook-verify-token`
- `crm-staging/razorpay-key-id`
- `crm-staging/razorpay-key-secret`
- `crm-staging/razorpay-webhook-secret`

---

## Phase 2: Prepare Terraform Configuration

### 2.1 Create ACM Certificate (If Not Done)

```bash
# Request certificate for your domain
aws acm request-certificate \
  --domain-name "crm-staging.yourdomain.com" \
  --validation-method DNS \
  --region $AWS_REGION

# Note the CertificateArn from output
# Example: arn:aws:acm:ap-southeast-2:123456789012:certificate/abc-def-ghi
```

**IMPORTANT:** Complete DNS validation before proceeding. Certificate must show status `ISSUED`.

```bash
# Check certificate status
aws acm describe-certificate \
  --certificate-arn "arn:aws:acm:..." \
  --region $AWS_REGION \
  --query 'Certificate.Status'
```

### 2.2 Create terraform.tfvars

Create `infra/staging/terraform.tfvars`:

```hcl
# Project Configuration
region      = "ap-southeast-2"  # Sydney
name        = "crm-staging"
github_repo = "YourGitHubUsername/CRM"  # Replace with your repo

# ACM Certificate (MUST be ISSUED status)
acm_certificate_arn = "arn:aws:acm:ap-southeast-2:123456789012:certificate/your-cert-id"

# Budget Alerts
budget_emails      = ["your-email@example.com"]
monthly_budget_usd = 30

# Authentication Configuration
auth_jwt_issuer   = "crm-api"
auth_jwt_audience = "crm-client"

# CRITICAL: Browser origins for CSRF protection
# Must be exact HTTPS URLs, no wildcards, no trailing slashes
auth_allowed_origins = ["https://crm-staging.yourdomain.com"]

# ECS Configuration
desired_count = 1  # Number of containers (1 for staging)
cpu           = 256
memory        = 512

# Database Configuration
database_instance_class        = "db.t4g.micro"  # Free tier eligible
database_allocated_storage_gib = 20

# Application Configuration
storage_limit_bytes = 52428800  # 50 MiB
job_max_attempts    = 3

# OIDC Provider (set false if already exists in your AWS account)
create_github_oidc_provider = true
```

### 2.3 Review Terraform Variables

The following secrets will be referenced by ARN (Terraform will look them up):
- `${name}/database-url` (created by Terraform)
- `${name}/auth-database-url` (created by Terraform)
- `${name}/auth-jwt-secret` (you created above)
- `${name}/ops-token` (you created above)
- `${name}/razorpay-key-id` (you created above)
- `${name}/razorpay-key-secret` (you created above)
- `${name}/razorpay-webhook-secret` (you created above)

**Additional secrets needed (create now if planning to use):**
```bash
# If you plan to use Meta WhatsApp immediately
aws secretsmanager create-secret \
  --name "${NAME}/meta-app-secret" \
  --description "Meta App Secret for WhatsApp webhook signature verification" \
  --secret-string "<your-meta-app-secret-from-developer-console>" \
  --region $AWS_REGION
```

---

## Phase 3: Configure Terraform Backend (Recommended)

### 3.1 Create S3 Backend

```bash
# Create S3 bucket for Terraform state
aws s3api create-bucket \
  --bucket "${NAME}-terraform-state" \
  --region $AWS_REGION \
  --create-bucket-configuration LocationConstraint=$AWS_REGION

# Enable versioning
aws s3api put-bucket-versioning \
  --bucket "${NAME}-terraform-state" \
  --versioning-configuration Status=Enabled

# Enable encryption
aws s3api put-bucket-encryption \
  --bucket "${NAME}-terraform-state" \
  --server-side-encryption-configuration '{
    "Rules": [{
      "ApplyServerSideEncryptionByDefault": {
        "SSEAlgorithm": "AES256"
      }
    }]
  }'

# Block public access
aws s3api put-public-access-block \
  --bucket "${NAME}-terraform-state" \
  --public-access-block-configuration \
    "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"
```

### 3.2 Create DynamoDB Lock Table

```bash
aws dynamodb create-table \
  --table-name "${NAME}-terraform-lock" \
  --attribute-definitions AttributeName=LockID,AttributeType=S \
  --key-schema AttributeName=LockID,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST \
  --region $AWS_REGION
```

### 3.3 Configure Backend in Terraform

Add to `infra/staging/main.tf` (at the top, before any resources):

```hcl
terraform {
  backend "s3" {
    bucket         = "crm-staging-terraform-state"
    key            = "staging/terraform.tfstate"
    region         = "ap-southeast-2"
    dynamodb_table = "crm-staging-terraform-lock"
    encrypt        = true
  }

  required_version = ">= 1.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}
```

---

## Phase 4: Deploy Infrastructure

### 4.1 Initialize Terraform

```bash
cd infra/staging

# Initialize (downloads providers, sets up backend)
terraform init

# If migrating from local state:
# terraform init -migrate-state
```

### 4.2 Review Terraform Plan

```bash
# Generate and review plan
terraform plan -out=tfplan

# Review carefully:
# - Check resource counts (should be ~40-50 resources)
# - Verify no unexpected deletions
# - Confirm ACM certificate ARN is correct
# - Verify security group rules
# - Check secret ARNs
```

**Key Resources to Verify:**
- `aws_db_instance.this` - RDS PostgreSQL
- `aws_ecs_cluster.this` - ECS cluster
- `aws_ecs_service.backend` - ECS service
- `aws_lb.backend` - Application Load Balancer
- `aws_lb_listener.https` - HTTPS listener with ACM cert
- `aws_secretsmanager_secret.database_url` - Database credentials
- `aws_iam_role.task_execution` - ECS task execution role with secret access

### 4.3 Apply Terraform

```bash
# Apply the plan
terraform apply tfplan

# This will take 10-15 minutes (RDS creation is slow)
```

**Expected output:**
```
Apply complete! Resources: 47 added, 0 changed, 0 destroyed.

Outputs:
alb_dns_name = "crm-staging-alb-1234567890.ap-southeast-2.elb.amazonaws.com"
ecr_repository_url = "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/crm-staging-backend"
rds_endpoint = "crm-staging-db.xxxxxxxxxx.ap-southeast-2.rds.amazonaws.com:5432"
```

### 4.4 Update DNS

Point your domain to the ALB:

```bash
# Get ALB DNS name
terraform output -raw alb_dns_name
```

Create a CNAME record:
```
crm-staging.yourdomain.com -> crm-staging-alb-1234567890.ap-southeast-2.elb.amazonaws.com
```

Wait for DNS propagation (5-10 minutes).

---

## Phase 5: Bootstrap Database

### 5.1 Get Database Credentials

```bash
# Get database URL from secrets manager
aws secretsmanager get-secret-value \
  --secret-id "${NAME}/database-url" \
  --query SecretString \
  --output text \
  --region $AWS_REGION

# Get auth database URL
aws secretsmanager get-secret-value \
  --secret-id "${NAME}/auth-database-url" \
  --query SecretString \
  --output text \
  --region $AWS_REGION
```

### 5.2 Connect to RDS (Bastion or Tunnel)

**Option A: Temporary Security Group Rule (NOT for production)**

```bash
# Get your public IP
MY_IP=$(curl -s https://checkip.amazonaws.com)

# Allow your IP temporarily
aws ec2 authorize-security-group-ingress \
  --group-id $(terraform output -raw rds_security_group_id) \
  --protocol tcp \
  --port 5432 \
  --cidr ${MY_IP}/32 \
  --region $AWS_REGION
```

**Option B: EC2 Bastion (Recommended)**

Create a small EC2 instance in the same VPC and use SSH tunnel.

### 5.3 Apply Schema and Migrations

```bash
# From your local machine (if using temp security group rule)
export RDS_HOST="<rds-endpoint-from-terraform>"
export DATABASE_URL="postgres://app_user:<password>@${RDS_HOST}:5432/postgres"
export MIGRATION_DATABASE_URL="postgres://postgres:<master-password>@${RDS_HOST}:5432/postgres"

# Apply base schema
psql "$MIGRATION_DATABASE_URL" -f db/schema.sql

# Run migrations
node scripts/run-migrations.mjs

# Set auth_app_user password (must match AUTH_DATABASE_URL secret)
psql "$MIGRATION_DATABASE_URL" -c "ALTER ROLE auth_app_user WITH PASSWORD '<auth-password>';"

# Optional: Seed test data
psql "$MIGRATION_DATABASE_URL" -f db/seed.sql
```

### 5.4 Bootstrap First Admin User

```bash
export BOOTSTRAP_ADMIN_EMAIL="admin@yourdomain.com"
export BOOTSTRAP_ADMIN_PASSWORD="<strong-random-password-min-12-chars>"
export BOOTSTRAP_ADMIN_INSTITUTE_ID="$(uuidgen)"  # Or use existing institute UUID

# Create first admin
node scripts/bootstrap-admin.mjs

# IMPORTANT: Save the institute UUID and admin password securely!
```

### 5.5 Remove Temporary Security Group Rule

```bash
# If you used Option A, remove the rule now
aws ec2 revoke-security-group-ingress \
  --group-id $(terraform output -raw rds_security_group_id) \
  --protocol tcp \
  --port 5432 \
  --cidr ${MY_IP}/32 \
  --region $AWS_REGION
```

---

## Phase 6: Configure GitHub Actions

### 6.1 Set GitHub Repository Variables

Go to your GitHub repository → Settings → Secrets and variables → Actions → Variables

**Add Repository Variables:**
- `AWS_ROLE_ARN`: (get from Terraform: `terraform output -raw github_deploy_role_arn`)
- `AWS_REGION`: `ap-southeast-2` (or your region)
- `STAGING_NAME`: `crm-staging`
- `STAGING_BASE_URL`: `https://crm-staging.yourdomain.com`

### 6.2 Set GitHub Repository Secrets (If Needed)

Go to your GitHub repository → Settings → Secrets and variables → Actions → Secrets

**Generally NOT needed** (secrets are in AWS Secrets Manager), but if you need to override:
- `AWS_ACCOUNT_ID`: Your 12-digit AWS account ID

### 6.3 Trigger Deployment

```bash
# Push to main branch to trigger CI/CD
git push origin main

# Or manually trigger workflow from GitHub Actions UI
```

**GitHub Actions will:**
1. Run all tests (must pass)
2. Build Docker image
3. Push to ECR
4. Register new ECS task definition
5. Run migration task on ECS
6. Update ECS service
7. Wait for service stable
8. Check health endpoints

**Monitor deployment:**
- GitHub Actions UI: See workflow progress
- CloudWatch Logs: `/ecs/crm-staging-backend`
- ECS Console: Watch task deployment

---

## Phase 7: Verify Deployment

### 7.1 Health Checks

```bash
# HTTPS health check (should return 200 OK)
curl -v https://crm-staging.yourdomain.com/health

# Ready check (should show database available)
curl -s https://crm-staging.yourdomain.com/ready | jq
```

Expected response:
```json
{
  "status": "running",
  "database": "available",
  "timestamp": "2026-12-01T12:00:00.000Z"
}
```

### 7.2 HTTP to HTTPS Redirect

```bash
# Should return 301 redirect to HTTPS
curl -I http://crm-staging-alb-1234567890.ap-southeast-2.elb.amazonaws.com/health
```

Expected:
```
HTTP/1.1 301 Moved Permanently
Location: https://crm-staging-alb-1234567890.ap-southeast-2.elb.amazonaws.com:443/health
```

### 7.3 Test Login

**Open in browser:** `https://crm-staging.yourdomain.com`

1. Click "Login" or navigate to login page
2. Enter bootstrap admin email and password
3. Should redirect to CRM dashboard
4. Verify you can see dashboard data
5. Try creating a test student
6. Verify data persists

### 7.4 Test Authentication Flows

**Test Token Refresh:**
1. Login and stay on page for 16+ minutes (access token expires at 15min)
2. Perform an action (e.g., click to students page)
3. Should automatically refresh token (no re-login required)

**Test Logout:**
1. Click logout
2. Should redirect to login page
3. Try accessing `/api/dashboard` - should return 401

**Test RBAC (If you have multiple users):**
1. Create STAFF user via admin account
2. Login as STAFF
3. Try deleting a student - should be blocked (403)
4. Try creating a user - should be blocked (403)

### 7.5 Check Logs

```bash
# View recent ECS logs
aws logs tail /ecs/${NAME}-backend --follow --region $AWS_REGION

# Look for:
# - No error messages
# - Successful authentication events
# - Database connections healthy
# - No RLS violations
```

---

## Phase 8: Monitoring and Alerts

### 8.1 CloudWatch Alarms (Recommended)

```bash
# High error rate alarm
aws cloudwatch put-metric-alarm \
  --alarm-name "${NAME}-high-error-rate" \
  --alarm-description "Alert on high 5xx error rate" \
  --metric-name HTTPCode_Target_5XX_Count \
  --namespace AWS/ApplicationELB \
  --statistic Sum \
  --period 300 \
  --evaluation-periods 2 \
  --threshold 10 \
  --comparison-operator GreaterThanThreshold \
  --dimensions Name=LoadBalancer,Value=<alb-full-name> \
  --alarm-actions <sns-topic-arn> \
  --region $AWS_REGION

# High CPU alarm
aws cloudwatch put-metric-alarm \
  --alarm-name "${NAME}-high-cpu" \
  --alarm-description "Alert on high CPU utilization" \
  --metric-name CPUUtilization \
  --namespace AWS/ECS \
  --statistic Average \
  --period 300 \
  --evaluation-periods 2 \
  --threshold 80 \
  --comparison-operator GreaterThanThreshold \
  --dimensions Name=ServiceName,Value=${NAME}-backend Name=ClusterName,Value=${NAME} \
  --region $AWS_REGION
```

### 8.2 Budget Alert

Already configured via Terraform (`budget_emails` variable), but verify:

```bash
aws budgets describe-budgets --account-id $(aws sts get-caller-identity --query Account --output text)
```

---

## Phase 9: Post-Deployment Tasks

### 9.1 Document Credentials

Create a secure document (e.g., in 1Password, LastPass, or encrypted file) with:

- Bootstrap admin email and password
- Institute UUID
- Terraform backend bucket and DynamoDB table
- ACM certificate ARN
- Staging URL
- RDS endpoint (for emergencies)
- All secret names in Secrets Manager

### 9.2 Test Disaster Recovery

```bash
# Test RDS snapshot restore (do this after a few days)
aws rds create-db-snapshot \
  --db-instance-identifier ${NAME}-db \
  --db-snapshot-identifier ${NAME}-manual-test-$(date +%Y%m%d) \
  --region $AWS_REGION

# Verify snapshot created
aws rds describe-db-snapshots \
  --db-snapshot-identifier ${NAME}-manual-test-$(date +%Y%m%d) \
  --region $AWS_REGION
```

### 9.3 Set Up Monitoring Dashboard

Create a CloudWatch dashboard to monitor:
- ECS CPU and memory
- ALB request count and latency
- ALB 4xx and 5xx errors
- RDS connections and CPU
- RDS read/write IOPS

### 9.4 Schedule Regular Tasks

- **Weekly:** Review CloudWatch logs for errors
- **Monthly:** Review AWS bill vs budget
- **Monthly:** Rotate secrets (AUTH_JWT_SECRET, OPS_TOKEN)
- **Quarterly:** Test disaster recovery procedure
- **Quarterly:** Review and update dependencies

---

## Troubleshooting

### Issue: ECS Task Fails to Start

**Check:**
```bash
# View ECS service events
aws ecs describe-services \
  --cluster ${NAME} \
  --services ${NAME}-backend \
  --query 'services[0].events[0:10]' \
  --region $AWS_REGION

# View stopped tasks
aws ecs list-tasks \
  --cluster ${NAME} \
  --desired-status STOPPED \
  --region $AWS_REGION

# Describe a stopped task
aws ecs describe-tasks \
  --cluster ${NAME} \
  --tasks <task-arn> \
  --region $AWS_REGION
```

**Common causes:**
- Missing secrets in Secrets Manager
- Incorrect secret ARNs in task definition
- Database connection failed
- Out of memory (increase `memory` in terraform.tfvars)

### Issue: 502 Bad Gateway

**Check:**
```bash
# View target health
aws elbv2 describe-target-health \
  --target-group-arn $(terraform output -raw target_group_arn) \
  --region $AWS_REGION
```

**Common causes:**
- ECS task not responding on port 3000
- Health check path `/health` returning non-200
- Security group blocking ALB → ECS traffic
- Database connection timeout

### Issue: Authentication Fails

**Check:**
```bash
# Verify AUTH_JWT_SECRET exists
aws secretsmanager get-secret-value \
  --secret-id ${NAME}/auth-jwt-secret \
  --region $AWS_REGION

# Check ECS logs for auth errors
aws logs tail /ecs/${NAME}-backend --filter "AUTH" --region $AWS_REGION
```

**Common causes:**
- AUTH_JWT_SECRET not set or too short
- AUTH_ALLOWED_ORIGINS doesn't match browser origin
- Cookie not being set (check HTTPS)
- Database auth tables not migrated

### Issue: Migrations Fail

**Check:**
```bash
# View migration task logs
aws logs tail /ecs/${NAME}-db-migrate --region $AWS_REGION
```

**Common causes:**
- MIGRATION_DATABASE_URL secret not set
- RDS not reachable from ECS (security group)
- Migration already applied (check `schema_migrations` table)
- Syntax error in migration file

---

## Rollback Procedure

### Emergency Rollback (Revert to Previous Version)

```bash
# List recent ECS task definitions
aws ecs list-task-definitions \
  --family-prefix ${NAME}-backend \
  --sort DESC \
  --max-items 5 \
  --region $AWS_REGION

# Update service to previous task definition
aws ecs update-service \
  --cluster ${NAME} \
  --service ${NAME}-backend \
  --task-definition ${NAME}-backend:<previous-revision> \
  --region $AWS_REGION

# Wait for rollback to complete
aws ecs wait services-stable \
  --cluster ${NAME} \
  --services ${NAME}-backend \
  --region $AWS_REGION
```

### Rollback Database Migrations

**NOT RECOMMENDED** unless absolutely necessary:

```bash
# Connect to RDS
psql "$MIGRATION_DATABASE_URL"

# Check applied migrations
SELECT * FROM schema_migrations ORDER BY applied_at DESC;

# DANGEROUS: Manually revert migration (requires SQL knowledge)
# Example: DROP TABLE if migration created one
# This is why we test migrations thoroughly before production!
```

---

## Security Checklist

After deployment, verify:

- [ ] HTTPS enforced (HTTP redirects to HTTPS with 301)
- [ ] ACM certificate valid and not expiring soon
- [ ] Security groups restrict RDS to ECS only
- [ ] Security groups restrict ECS to ALB only
- [ ] IAM roles follow least privilege
- [ ] Secrets stored in Secrets Manager, not environment variables
- [ ] Budget alerts configured
- [ ] CloudWatch alarms configured
- [ ] No public access to S3 buckets
- [ ] RDS encryption at rest enabled
- [ ] RDS automated backups enabled (7 days retention)
- [ ] ECS task logs going to CloudWatch
- [ ] GitHub OIDC provider configured correctly
- [ ] No hardcoded credentials in code or config

---

## Success Criteria

Deployment is successful when:

✅ **Infrastructure:**
- Terraform apply completes without errors
- All AWS resources created
- RDS instance running and accessible from ECS
- ALB healthy and responding to HTTPS

✅ **Application:**
- ECS service running with desired count
- Health endpoint returns 200 OK
- Ready endpoint shows database available
- No errors in CloudWatch logs

✅ **Authentication:**
- Login page loads over HTTPS
- Admin user can login
- JWT tokens issued and verified
- Refresh tokens work correctly
- Logout works correctly

✅ **Security:**
- RLS isolation verified (manual test)
- Cross-institute access blocked
- HTTPS enforced
- Secure cookies set

✅ **Monitoring:**
- CloudWatch logs collecting
- Budget alerts configured
- Alarms sending notifications

---

## Maintenance

### Weekly Tasks
- Review CloudWatch logs for errors
- Check ECS service health
- Verify backup snapshots created

### Monthly Tasks
- Review AWS bill vs budget
- Update dependencies if security patches available
- Test disaster recovery snapshot restore
- Rotate OPS_TOKEN and ATTENDANCE_DEVICE_TOKEN

### Quarterly Tasks
- Rotate AUTH_JWT_SECRET (requires downtime or dual-key strategy)
- Security audit
- Performance review
- Capacity planning

---

## Support Contacts

- **AWS Support:** https://console.aws.amazon.com/support/
- **GitHub Issues:** https://github.com/YourUsername/CRM/issues
- **Team Lead:** [Your Name/Email]
- **On-Call:** [On-call schedule/contact]

---

**Next Steps:** After successful staging deployment, proceed to `PRODUCTION_READINESS_CHECKLIST.md` (create separately).

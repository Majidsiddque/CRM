# 🚀 Quick Start - Deploy in 2 Hours

**Goal:** Get your CRM running on AWS staging in under 2 hours

---

## ✅ Prerequisites (5 minutes)

Before starting, ensure you have:

```bash
# Check versions
node --version        # Should be v20.x or v22.x
docker --version      # For local testing
aws --version         # For deployment
terraform --version   # For infrastructure

# Verify AWS credentials
aws sts get-caller-identity

# Clone if you haven't
git clone https://github.com/Majidsiddque/CRM.git
cd CRM
npm install
```

---

## 🎯 Deployment Steps

### Step 1: Generate Secrets (10 minutes)

```bash
# Generate all secrets at once
echo "=== Generated Secrets ==="
echo "AUTH_JWT_SECRET:"
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
echo ""
echo "OPS_TOKEN:"
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
echo ""
echo "ATTENDANCE_DEVICE_TOKEN:"
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
echo ""
echo "WHATSAPP_WEBHOOK_VERIFY_TOKEN:"
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
echo "==========================="

# SAVE THESE VALUES SECURELY!
```

Store in AWS Secrets Manager:

```bash
# Set your region and name
export AWS_REGION="ap-southeast-2"
export NAME="crm-staging"

# Create secrets (replace <value> with generated values above)
aws secretsmanager create-secret \
  --name "${NAME}/auth-jwt-secret" \
  --secret-string "<AUTH_JWT_SECRET>" \
  --region $AWS_REGION

aws secretsmanager create-secret \
  --name "${NAME}/ops-token" \
  --secret-string "<OPS_TOKEN>" \
  --region $AWS_REGION

aws secretsmanager create-secret \
  --name "${NAME}/attendance-device-token" \
  --secret-string "<ATTENDANCE_DEVICE_TOKEN>" \
  --region $AWS_REGION

aws secretsmanager create-secret \
  --name "${NAME}/whatsapp-webhook-verify-token" \
  --secret-string "<WHATSAPP_WEBHOOK_VERIFY_TOKEN>" \
  --region $AWS_REGION

# Razorpay secrets (use your Razorpay test credentials)
aws secretsmanager create-secret \
  --name "${NAME}/razorpay-key-id" \
  --secret-string "rzp_test_xxxxxxxxxxxxx" \
  --region $AWS_REGION

aws secretsmanager create-secret \
  --name "${NAME}/razorpay-key-secret" \
  --secret-string "<your-razorpay-secret>" \
  --region $AWS_REGION

aws secretsmanager create-secret \
  --name "${NAME}/razorpay-webhook-secret" \
  --secret-string "<your-razorpay-webhook-secret>" \
  --region $AWS_REGION
```

---

### Step 2: Request ACM Certificate (15 minutes)

```bash
# Request certificate for your domain
aws acm request-certificate \
  --domain-name "crm-staging.yourdomain.com" \
  --validation-method DNS \
  --region $AWS_REGION

# Note the CertificateArn from output
# Example: <PLACEHOLDER><PLACEHOLDER>:certificate/abc-def-ghi

# Check status (must be ISSUED before proceeding)
aws acm describe-certificate \
  --certificate-arn "<PLACEHOLDER>" \
  --region $AWS_REGION \
  --query 'Certificate.Status'

# Complete DNS validation in your domain provider
# Wait until status shows "ISSUED"
```

---

### Step 3: Configure Terraform (10 minutes)

```bash
cd infra/staging

# Create terraform.tfvars
cat > terraform.tfvars <<'EOF'
# Project
region      = "ap-southeast-2"
name        = "crm-staging"
github_repo = "YourGitHubUsername/CRM"  # CHANGE THIS

# ACM Certificate (MUST be ISSUED)
acm_certificate_arn = "<PLACEHOLDER><PLACEHOLDER>:certificate/your-cert-id"  # CHANGE THIS

# Budget
budget_emails      = ["your-email@example.com"]  # CHANGE THIS
monthly_budget_usd = 30

# Auth
auth_jwt_issuer   = "crm-api"
auth_jwt_audience = "crm-client"
auth_allowed_origins = ["https://crm-staging.yourdomain.com"]  # CHANGE THIS

# ECS
desired_count = 1
cpu           = 256
memory        = 512

# Database
database_instance_class        = "db.t4g.micro"
database_allocated_storage_gib = 20

# App
storage_limit_bytes = 52428800
job_max_attempts    = 3

# OIDC
create_github_oidc_provider = true
EOF

# Review the file
cat terraform.tfvars
```

---

### Step 4: Deploy Infrastructure (20 minutes)

```bash
# Still in infra/staging/
terraform init
terraform plan  # Review carefully

# If plan looks good, apply
terraform apply  # Type 'yes' when prompted

# Save these outputs
terraform output alb_dns_name
terraform output github_deploy_role_arn
terraform output database_url_secret_arn
terraform output auth_database_url_secret_arn
```

---

### Step 5: Update DNS (5 minutes)

```bash
# Get ALB DNS name
ALB_DNS=$(terraform output -raw alb_dns_name)
echo "Point your domain to: $ALB_DNS"

# Create CNAME record in your DNS provider:
# crm-staging.yourdomain.com -> <ALB_DNS>

# Wait for DNS propagation (5-10 minutes)
nslookup crm-staging.yourdomain.com
```

---

### Step 6: Bootstrap Database (15 minutes)

```bash
# Get RDS endpoint
RDS_HOST=$(terraform output -raw rds_endpoint | cut -d: -f1)

# Get database credentials from Secrets Manager
DATABASE_URL_SECRET=$(terraform output -raw database_url_secret_arn)
AUTH_DATABASE_URL_SECRET=$(terraform output -raw auth_database_url_secret_arn)

# Option 1: Temporary security group rule (remove after!)
MY_IP=$(curl -s https://checkip.amazonaws.com)
RDS_SG=$(terraform output -raw rds_security_group_id)

aws ec2 authorize-security-group-ingress \
  --group-id $RDS_SG \
  --protocol tcp \
  --port 5432 \
  --cidr ${MY_IP}/32 \
  --region $AWS_REGION

# Apply schema
export MIGRATION_DATABASE_URL="postgres://postgres:<master-password>@${RDS_HOST}:5432/postgres"
psql "$MIGRATION_DATABASE_URL" -f ../../db/schema.sql

# Run migrations
node ../../scripts/run-migrations.mjs

# Set auth_app_user password
psql "$MIGRATION_DATABASE_URL" -c "ALTER ROLE auth_app_user WITH PASSWORD '<auth-password>';"

# Optional: Seed test data
psql "$MIGRATION_DATABASE_URL" -f ../../db/seed.sql

# Remove temporary security group rule
aws ec2 revoke-security-group-ingress \
  --group-id $RDS_SG \
  --protocol tcp \
  --port 5432 \
  --cidr ${MY_IP}/32 \
  --region $AWS_REGION
```

---

### Step 7: Create First Admin (5 minutes)

```bash
# Back to repo root
cd ../..

# Generate institute ID
export BOOTSTRAP_ADMIN_INSTITUTE_ID=$(uuidgen)
echo "Save this Institute ID: $BOOTSTRAP_ADMIN_INSTITUTE_ID"

# Set admin credentials
export BOOTSTRAP_ADMIN_EMAIL="admin@yourdomain.com"
export BOOTSTRAP_ADMIN_PASSWORD="<strong-random-password-min-12-chars>"
export DATABASE_URL="<from-secrets-manager>"
export AUTH_DATABASE_URL="<from-secrets-manager>"

# Create admin
node scripts/bootstrap-admin.mjs

# SAVE THE INSTITUTE ID AND PASSWORD SECURELY!
```

---

### Step 8: Configure GitHub Actions (5 minutes)

```bash
# Get GitHub deploy role ARN
GITHUB_ROLE_ARN=$(cd infra/staging && terraform output -raw github_deploy_role_arn)
echo "GitHub Role ARN: $GITHUB_ROLE_ARN"
```

**In GitHub:**
1. Go to: Settings → Secrets and variables → Actions → Variables
2. Add these variables:
   - `AWS_ROLE_ARN`: (paste the role ARN from above)
   - `AWS_REGION`: `ap-southeast-2`
   - `STAGING_NAME`: `crm-staging`
   - `STAGING_BASE_URL`: `https://crm-staging.yourdomain.com`

---

### Step 9: Deploy Application (10 minutes)

```bash
# Push to trigger deployment
git push origin main

# Monitor deployment
# Visit: https://github.com/YourUsername/CRM/actions

# Wait for:
# 1. Confirm the build job is green for the pushed commit
# 2. Deploy job: ✅ Green (deployment complete)
```

---

### Step 10: Verify Deployment (10 minutes)

```bash
# Wait for DNS propagation and deployment
sleep 60

# Check health
curl https://crm-staging.yourdomain.com/health

# Should return:
# {"status":"running","timestamp":"..."}

# Check ready
curl https://crm-staging.yourdomain.com/ready

# Should return:
# {"status":"running","database":"available",...}

# Try logging in via browser
open https://crm-staging.yourdomain.com
```

---

## ✅ Success Checklist

After completing all steps, verify:

- [ ] Secrets stored in AWS Secrets Manager (7 secrets)
- [ ] ACM certificate issued and valid
- [ ] Terraform applied successfully
- [ ] DNS pointing to ALB
- [ ] Database schema applied
- [ ] Migrations run (8 migrations)
- [ ] First admin user created
- [ ] GitHub Actions configured
- [ ] Application deployed
- [ ] Health endpoint returns 200
- [ ] Ready endpoint shows database available
- [ ] Can login via browser
- [ ] Can see CRM dashboard

---

## 🎯 Total Time Estimate

| Step | Time | Cumulative |
|------|------|------------|
| Prerequisites | 5 min | 5 min |
| Generate Secrets | 10 min | 15 min |
| Request Certificate | 15 min | 30 min |
| Configure Terraform | 10 min | 40 min |
| Deploy Infrastructure | 20 min | 60 min |
| Update DNS | 5 min | 65 min |
| Bootstrap Database | 15 min | 80 min |
| Create Admin | 5 min | 85 min |
| Configure GitHub | 5 min | 90 min |
| Deploy Application | 10 min | 100 min |
| Verify | 10 min | 110 min |

**Total:** ~2 hours (110 minutes)

---

## 🆘 Quick Troubleshooting

### Terraform apply fails
```bash
# Check AWS credentials
aws sts get-caller-identity

# Check certificate status
aws acm describe-certificate --certificate-arn <arn>
```

### Database connection fails
```bash
# Verify security group allows your IP
aws ec2 describe-security-groups --group-ids <sg-id>

# Check RDS is available
aws rds describe-db-instances --db-instance-identifier crm-staging-db
```

### GitHub Actions deployment fails
```bash
# Check if infrastructure exists
aws ecs describe-clusters --clusters crm-staging

# Check if secrets exist
aws secretsmanager list-secrets | grep crm-staging
```

### Can't login
```bash
# Check admin was created
export DATABASE_URL="<from-secrets>"
psql "$DATABASE_URL" -c "SELECT email, is_active FROM users;"

# Check session in logs
aws logs tail /ecs/crm-staging-backend --follow
```

---

## 📚 Next Steps

After successful deployment:

1. **Test Authentication**
   - Login with admin credentials
   - Create additional users (STAFF, VIEWER)
   - Test role permissions

2. **Monitor**
   - Check CloudWatch logs: `/ecs/crm-staging-backend`
   - Set up CloudWatch alarms
   - Monitor AWS billing

3. **Configure Features**
   - Add Razorpay webhook URL
   - Configure WhatsApp (optional)
   - Set up attendance devices (optional)

4. **Plan Production**
   - Run staging for 1+ week
   - Complete manual testing
   - Schedule production deployment

---

## 🎉 You're Done!

Your CRM is now live at: **https://crm-staging.yourdomain.com**

**Login with:**
- Email: (your BOOTSTRAP_ADMIN_EMAIL)
- Password: (your BOOTSTRAP_ADMIN_PASSWORD)
- Institute: (your BOOTSTRAP_ADMIN_INSTITUTE_ID)

---

**Need help?** Check `STAGING_DEPLOYMENT_GUIDE.md` for detailed instructions.

**Found an issue?** Check `CRM_INTEGRATION_AUDIT_REPORT.md` for troubleshooting.

**Ready for production?** Plan for 1+ week of staging testing first.

🚀 **Happy deploying!**

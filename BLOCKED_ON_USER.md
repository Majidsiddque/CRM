# Blocked Items - Action Required

**Date**: 2026-12-06  
**Status**: Deployment blocked on required Terraform configuration

## Critical Discovery

✅ **Staging infrastructure already exists and is running**
- ECS cluster `crm-staging` is ACTIVE with 1 task
- ALB: `crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com`
- Health: HTTP 200 {"status":"running"}
- **But**: Running old code (Dec 1), no HTTPS, missing auth secrets

⚠️ **GitHub Actions deploy is broken**
- Infrastructure check fails due to missing IAM permission
- Deploys are silently skipped (shows green but does nothing)
- PR #8 created to make this fail red instead

## Priority 1: ACM Certificate (BLOCKING EVERYTHING)

**Required**: ISSUED AWS Certificate Manager certificate in ap-southeast-2

### Steps:
1. **Choose your staging domain** (e.g., `staging.crm.yourdomain.com`)
2. **Request certificate** in ACM:
   ```powershell
   # Option 1: Console
   # Go to AWS Console → Certificate Manager → Request certificate
   
   # Option 2: CLI
   aws acm request-certificate `
     --domain-name staging.crm.yourdomain.com `
     --validation-method DNS `
     --region ap-southeast-2
   ```
3. **Validate certificate**:
   - DNS validation: Add CNAME record to your DNS
   - Or email validation: Click link in email
4. **Wait for ISSUED status**:
   ```powershell
   aws acm list-certificates --region ap-southeast-2
   # Check Status column = "ISSUED"
   ```
5. **Copy the certificate ARN** (looks like: `arn:aws:acm:ap-southeast-2:355437694136:certificate/...`)

**Current status**: ❌ No certificates found in account 355437694136

## Priority 2: Configure Terraform Variables

**File**: `infra/staging/terraform.tfvars`

**Add these two lines**:
```hcl
acm_certificate_arn = "arn:aws:acm:ap-southeast-2:355437694136:certificate/YOUR-CERT-ID-HERE"
auth_allowed_origins = ["https://staging.crm.yourdomain.com"]
```

**Rules**:
- `acm_certificate_arn`: Must be ISSUED certificate in ap-southeast-2
- `auth_allowed_origins`: Must be HTTPS, no wildcards, same domain as certificate

## Priority 3: Review and Approve Terraform Plan

**After variables are set**, I will:
1. Run `terraform plan -out tfplan` in `infra/staging/`
2. Save and present the full plan summary
3. Highlight any REPLACE actions (downtime risk)
4. **Wait for your explicit approval** before applying

**Expected changes**:
- ➕ Create HTTPS listener on ALB
- ➕ Create 2 new secrets (auth-database-url, auth-jwt-secret)
- ✏️ Update task definitions (add NODE_ENV, new secret ARNs)
- ✏️ Update IAM policies (fix DescribeClusters permission)

## Priority 4: Approve Workflow Fix

**PR #8**: https://github.com/Majidsiddque/CRM/pull/8
- Changes deploy check to fail red when infrastructure missing
- Makes IAM permission gap visible
- **Status**: Waiting for CI to complete, then needs your approval

## Priority 5: Set Auth Secret Values

**After Terraform creates the secrets**, I will need you to provide:

1. **AUTH_DATABASE_URL**
   - Get from: database admin or migration output
   - Format: `postgres://auth_app_user:PASSWORD@HOST:5432/DB_NAME?sslmode=require`

2. **AUTH_JWT_SECRET**
   - Generate: `openssl rand -base64 32` or similar
   - Minimum: 32 random bytes

I will then set these values in AWS Secrets Manager (no manual console work needed).

## What I Completed Today

### Phase 1: Access ✅
- Verified AWS CLI access in ap-southeast-2
- Account: 355437694136, Role: AccountFullAccessRole

### Phase 2: Deploy Analysis ✅
- Analyzed run 47668812831 deploy skip
- Found root cause: GitHub OIDC role missing `ecs:DescribeClusters`
- Created PR #8 to fail red instead of skip: https://github.com/Majidsiddque/CRM/pull/8

### Phase 3: Terraform Investigation ✅
- Confirmed terraform.tfstate exists (53 resources)
- Identified missing required variables
- Discovered infrastructure already exists and running
- Found IAM permissions gap in GitHub deploy role
- Verified ATTENDANCE_DEVICE_TOKEN exists (64 chars)
- Identified missing auth secrets (not created yet)

### Evidence Saved ✅
All in `docs/evidence/` with today's date:
- `deploy-staging-analysis-2026-12-06.md`
- `terraform-readiness-2026-12-06.md`
- `infrastructure-access-2026-12-06-detailed.md`
- `staging-currently-deployed-2026-12-06.md`
- `github-oidc-permissions-gap-2026-12-06.md`
- `github-deploy-role-policy-2026-12-06.json`
- `phase-status-2026-12-06.md`

## What's Blocked

❌ **Phase 3**: Terraform plan (need certificate ARN + auth origins)  
❌ **Phase 4**: Terraform apply (need plan approval)  
❌ **Phase 5**: Machine experiments (need new deployment)  
❌ **Phase 6**: Jobs testing (need new deployment)  
❌ **Phase 7**: Video/storage (need new deployment)  
❌ **Phase 8**: Write-up (need completed experiments)

## Next Steps When You're Ready

### Step 1: Tell me your staging domain
Example: "Use `staging-crm.example.com`"

### Step 2: I'll help you request the ACM certificate
I can run the AWS CLI command for you if you have DNS access.

### Step 3: Validate the certificate
You'll need to add a DNS CNAME record (I'll show you exactly what).

### Step 4: Once ISSUED, give me the ARN
I'll update terraform.tfvars and run the plan.

### Step 5: Review and approve the plan
I'll show you every change Terraform will make.

### Step 6: Apply and proceed through all phases
Complete deployment, security testing, experiments, and final write-up.

## Alternative: Test Without Custom Domain (Not Recommended)

If you want to test without a custom domain:
1. We can use the ALB DNS name directly
2. But ACM certificates can't be issued for AWS ELB DNS names
3. We'd need to either:
   - Import an existing certificate
   - Or temporarily remove the HTTPS requirement from Terraform

**Recommendation**: Use a real subdomain for proper HTTPS testing.

## Questions?

- Need help choosing a domain?
- Want to understand any of the Terraform changes?
- Concerned about downtime or risks?
- Need clarification on any evidence files?

**I'm ready to continue as soon as you provide the certificate ARN and auth_allowed_origins.**

# Terraform Readiness Check - 2026-12-06

## Status: BLOCKED - Missing Required Variables

### Local State Exists
✅ `infra/staging/terraform.tfstate` exists (local state file found)
✅ `infra/staging/terraform.tfstate.backup` exists

### Current Configuration
File: `infra/staging/terraform.tfvars`
```
github_repo   = "Majidsiddque/CRM"
budget_emails = ["salonikori1314@gmail.com"]
region        = "ap-southeast-2"
```

### Missing Required Variables

The following variables are REQUIRED but not set in terraform.tfvars:

#### 1. `acm_certificate_arn` (REQUIRED)
- **Type**: string
- **Description**: ARN of the ISSUED AWS Certificate Manager (ACM) certificate in ap-southeast-2 for the HTTPS ALB listener
- **Format**: `arn:aws:acm:ap-southeast-2:355437694136:certificate/[certificate-id]`
- **Status**: ❌ NOT SET

**To obtain**:
- Either request a certificate in ACM for your domain in ap-southeast-2
- Or provide an existing ISSUED certificate ARN from ACM in ap-southeast-2

#### 2. `auth_allowed_origins` (REQUIRED)
- **Type**: list(string)
- **Description**: Explicit HTTPS origins allowed for authenticated browser refresh/logout CSRF validation
- **Format**: `["https://staging.crm.example.com"]` (no wildcards, no trailing paths)
- **Status**: ❌ NOT SET

**Examples**:
- If using ALB DNS directly: `["https://crm-staging-alb-123456789.ap-southeast-2.elb.amazonaws.com"]`
- If using custom domain: `["https://staging.crm.example.com"]`

### Other Optional Variables (Already Have Defaults)
- `create_github_oidc_provider`: defaults to true (can be set to false if provider exists)
- `monthly_budget_usd`: defaults to 30
- `desired_count`: defaults to 1
- All other secrets/DB config: use Terraform-managed defaults

## Next Steps

**USER MUST PROVIDE**:
1. An ISSUED ACM certificate ARN in ap-southeast-2 (must be validated and in ISSUED state)
2. The auth_allowed_origins list (at least one HTTPS origin)

Once these are provided, add them to `infra/staging/terraform.tfvars`:
```
acm_certificate_arn = "arn:aws:acm:ap-southeast-2:355437694136:certificate/YOUR-CERT-ID"
auth_allowed_origins = ["https://YOUR-STAGING-ORIGIN"]
```

Then:
1. Run `terraform init` (if needed)
2. Run `terraform plan -out tfplan`
3. Review the plan
4. Run `terraform apply tfplan` (after user approval)

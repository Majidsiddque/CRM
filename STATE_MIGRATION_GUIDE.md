# Terraform State Migration: Local → S3 (Quick Guide)

**Status:** ⚠️ REQUIRED BEFORE NEXT TEAM DEPLOYMENT  
**Time Required:** ~30 minutes  
**Risk Level:** Medium (follow backup procedures)

---

## Why This Matters

Your Terraform state is currently in `infra/staging/terraform.tfstate` (local file). This creates problems:

- ❌ Not shared with team members
- ❌ No protection against concurrent `terraform apply` (can corrupt state)
- ❌ No version history or rollback capability
- ❌ State file on your personal machine (not backed up centrally)

**What happens if you lose the state file?**
- Terraform loses track of 50+ AWS resources (RDS, ECS, S3, etc.)
- Cannot safely update infrastructure
- Must manually import all resources or recreate from scratch

---

## Migration Steps

### Pre-Flight Checks

```bash
# 1. Verify you're authenticated
aws sts get-caller-identity
# Should show: Account: <PLACEHOLDER>, Region: ap-southeast-2

# 2. Verify local state exists
ls infra/staging/terraform.tfstate
# Should exist with ~60KB of JSON

# 3. Backup current state (CRITICAL)
cd infra/staging
cp terraform.tfstate terraform.tfstate.backup-$(date +%Y%m%d-%H%M%S)
cp terraform.tfstate.backup terraform.tfstate.backup2-$(date +%Y%m%d-%H%M%S)

# 4. Verify backups
ls -lh terraform.tfstate.backup*
# Should show 2-3 backup files
```

---

## Step 1: Create S3 Backend (Bootstrap)

Create `infra/bootstrap/main.tf`:

```hcl
terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }
}

provider "aws" {
  region = "ap-southeast-2"
  default_tags {
    tags = {
      Project     = "crm"
      Environment = "infrastructure"
      ManagedBy   = "terraform"
    }
  }
}

data "aws_caller_identity" "current" {}

# S3 bucket for Terraform state
resource "aws_s3_bucket" "terraform_state" {
  bucket = "crm-terraform-state-${data.aws_caller_identity.current.account_id}"
  
  lifecycle {
    prevent_destroy = true
  }
  
  tags = {
    Name = "Terraform State Storage"
  }
}

# Enable versioning (rollback capability)
resource "aws_s3_bucket_versioning" "terraform_state" {
  bucket = aws_s3_bucket.terraform_state.id
  versioning_configuration {
    status = "Enabled"
  }
}

# Encrypt state at rest
resource "aws_s3_bucket_server_side_encryption_configuration" "terraform_state" {
  bucket = aws_s3_bucket.terraform_state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Block all public access
resource "aws_s3_bucket_public_access_block" "terraform_state" {
  bucket = aws_s3_bucket.terraform_state.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# DynamoDB table for state locking
resource "aws_dynamodb_table" "terraform_locks" {
  name         = "crm-terraform-locks"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"

  attribute {
    name = "LockID"
    type = "S"
  }

  lifecycle {
    prevent_destroy = true
  }
  
  tags = {
    Name = "Terraform State Locking"
  }
}

# Outputs for use in staging backend config
output "state_bucket" {
  value       = aws_s3_bucket.terraform_state.bucket
  description = "S3 bucket name for Terraform state"
}

output "lock_table" {
  value       = aws_dynamodb_table.terraform_locks.name
  description = "DynamoDB table for state locking"
}

output "region" {
  value       = "ap-southeast-2"
  description = "AWS region for state backend"
}
```

Deploy bootstrap infrastructure:

```bash
# Create bootstrap directory
mkdir -p infra/bootstrap
cd infra/bootstrap

# Copy the main.tf content above, then:
terraform init
terraform plan
# Review: Should create S3 bucket + DynamoDB table

terraform apply
# Type: yes

# Save outputs
terraform output -json > backend-config.json
cat backend-config.json
# Should show:
# {
#   "state_bucket": {"value": "crm-terraform-state-<PLACEHOLDER>"},
#   "lock_table": {"value": "crm-terraform-locks"},
#   "region": {"value": "ap-southeast-2"}
# }
```

---

## Step 2: Update Staging Backend Config

Edit `infra/staging/versions.tf`:

**Before:**
```hcl
terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }
  # For a team, move state to S3 (see README). Local state is fine for day one.
}
```

**After:**
```hcl
terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }

  backend "s3" {
    bucket         = "crm-terraform-state-<PLACEHOLDER>"
    key            = "staging/terraform.tfstate"
    region         = "ap-southeast-2"
    dynamodb_table = "crm-terraform-locks"
    encrypt        = true
  }
}
```

---

## Step 3: Migrate State

```bash
cd infra/staging

# CRITICAL: Verify backup exists
ls -lh terraform.tfstate.backup*

# Reinitialize Terraform with new backend
terraform init -migrate-state

# Terraform will prompt:
# 
# Initializing the backend...
# Do you want to copy existing state to the new backend?
#   Pre-existing state was found while migrating the previous "local" backend to the
#   newly configured "s3" backend. No existing state was found in the newly
#   configured "s3" backend. Do you want to copy this state to the new "s3"
#   backend? Enter "yes" to copy and "no" to start with an empty state.
#
# Type: yes

# Expected output:
# Successfully configured the backend "s3"! Terraform will automatically
# use this backend unless the backend configuration changes.
```

---

## Step 4: Verify Migration

```bash
# 1. Check S3 - state should be uploaded
aws s3 ls s3://crm-terraform-state-<PLACEHOLDER>/staging/
# Should show: terraform.tfstate

# 2. Download and compare (optional paranoia check)
aws s3 cp s3://crm-terraform-state-<PLACEHOLDER>/staging/terraform.tfstate /tmp/remote-state.tfstate
diff terraform.tfstate.backup /tmp/remote-state.tfstate
# Should be identical (or only differ in lineage/serial metadata)

# 3. Verify Terraform still knows about resources
terraform state list | wc -l
# Should show 50+ resources

# 4. Plan should show no changes
terraform plan
# Output: No changes. Your infrastructure matches the configuration.

# 5. Check DynamoDB (should be empty when no operation running)
aws dynamodb scan \
  --table-name crm-terraform-locks \
  --region ap-southeast-2
# Should show: "Count": 0
```

---

## Step 5: Test State Locking

Open **two terminals** and try concurrent operations:

**Terminal 1:**
```bash
cd infra/staging
terraform plan
# Leave this running
```

**Terminal 2:**
```bash
cd infra/staging
terraform plan
# Should immediately show:
# Error: Error acquiring the state lock
#
# Error message: ConditionalCheckFailedException: The conditional request failed
# Lock Info:
#   ID:        <some-uuid>
#   Path:      crm-terraform-state-<PLACEHOLDER>/staging/terraform.tfstate
#   Operation: OperationTypePlan
#   Who:       your-username@hostname
#   Created:   2026-12-01 12:34:56.789 +0000 UTC
```

✅ **This error is GOOD** - it means locking is working!

---

## Step 6: Clean Up Local State (Optional)

After verifying remote state works:

```bash
cd infra/staging

# Keep backups, remove working state
rm terraform.tfstate

# Local state is gone, Terraform uses S3 now
ls terraform.tfstate
# ls: cannot access 'terraform.tfstate': No such file or directory

# Verify still works
terraform plan
# Should succeed, reading from S3
```

---

## Step 7: Team Access Setup

Share these instructions with teammates:

### For Team Members

1. **IAM Permissions Required:**

Create IAM policy (or add to existing developer policy):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "TerraformStateBackendAccess",
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject"
      ],
      "Resource": "<PLACEHOLDER><PLACEHOLDER>/*"
    },
    {
      "Sid": "TerraformStateBackendList",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "<PLACEHOLDER><PLACEHOLDER>"
    },
    {
      "Sid": "TerraformStateLocking",
      "Effect": "Allow",
      "Action": [
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:DeleteItem"
      ],
      "Resource": "<PLACEHOLDER><PLACEHOLDER>:table/crm-terraform-locks"
    }
  ]
}
```

2. **Clone Repository:**
```bash
git clone https://github.com/Majidsiddque/CRM.git
cd CRM/infra/staging
```

3. **Initialize Terraform:**
```bash
terraform init
# Backend config is in versions.tf, automatically reads from S3

terraform plan
# Should show existing infrastructure (no changes)
```

4. **No local state needed** - Terraform automatically uses shared S3 state

---

## Rollback Procedure (If Migration Fails)

If something goes wrong during migration:

```bash
cd infra/staging

# 1. Remove backend config from versions.tf
# (delete the entire backend "s3" { ... } block)

# 2. Reinitialize with local backend
terraform init -migrate-state

# 3. Restore from backup
cp terraform.tfstate.backup terraform.tfstate

# 4. Verify
terraform plan
# Should work with local state again
```

---

## Common Issues

### Issue: "Error acquiring the state lock"

**Symptom:**
```
Error: Error acquiring the state lock
Lock Info:
  ID: <uuid>
  ...
```

**Cause:** Previous operation was interrupted (Ctrl+C, network failure, etc.)

**Fix:**
```bash
# ONLY IF YOU'RE SURE NO OTHER OPERATION IS RUNNING:
terraform force-unlock <LOCK-ID>
# Use the ID from the error message

# Or via AWS CLI:
aws dynamodb delete-item \
  --table-name crm-terraform-locks \
  --key '{"LockID": {"S": "<LOCK-ID>"}}' \
  --region ap-southeast-2
```

### Issue: "Failed to get existing workspaces"

**Symptom:**
```
Error: Failed to get existing workspaces: AccessDenied
```

**Cause:** IAM permissions missing for S3 ListBucket

**Fix:** Add `s3:ListBucket` permission (see Step 7)

### Issue: "Backend initialization required"

**Symptom:**
```
Backend configuration changed!
Terraform has detected that the configuration specified for the backend
has changed. Terraform will now check for existing state in the backends.
```

**Fix:**
```bash
terraform init -reconfigure
# Re-reads backend config and migrates state
```

---

## Cost Impact

**Monthly cost of state backend:**
- S3 storage: ~$0.001 (state file is <1 MB)
- S3 requests: ~$0.01 (dozens of read/write operations)
- DynamoDB: $0.00 (on-demand, only charged during `terraform apply`)

**Total: <$0.05/month** (essentially free)

---

## Success Criteria

✅ Migration is successful when:

1. `terraform plan` shows "No changes" after migration
2. S3 bucket contains `staging/terraform.tfstate`
3. Local `terraform.tfstate` can be deleted without breaking Terraform
4. Second `terraform plan` in another terminal shows lock error
5. Team members can run `terraform init` and see your infrastructure

---

## Next Steps After Migration

1. **Document in README:**
   ```bash
   # Update infra/staging/README.md with:
   - State backend location: s3://crm-terraform-state-<PLACEHOLDER>/staging/
   - Lock table: crm-terraform-locks
   - Required IAM permissions (link to this guide)
   ```

2. **Configure CI/CD** (if needed):
   - GitHub Actions can use same S3 backend
   - Add IAM role for GitHub OIDC with state backend permissions

3. **Set up state backup** (optional paranoia):
   ```bash
   # S3 versioning is already enabled, but you can also:
   aws s3 sync s3://crm-terraform-state-<PLACEHOLDER> ./state-backups/
   # Run weekly via cron/scheduled task
   ```

4. **Review team workflows:**
   - Document: "Always run `terraform plan` before `apply`"
   - Document: "Never force-unlock unless certain no one else is running"
   - Document: "Check #infrastructure channel before major applies"

---

**Migration Status: PENDING**  
**Next Action:** Execute Step 1 (create bootstrap infrastructure)  
**Estimated Time:** 30 minutes  
**Risk Level:** Low (with backups)

---

Questions? Issues during migration? Document them in this file for future reference.

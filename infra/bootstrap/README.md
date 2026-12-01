# Terraform State Backend (Bootstrap)

This directory contains the infrastructure for Terraform remote state management.

## Purpose

Creates:
- **S3 Bucket:** `crm-terraform-state-355437694136` - stores Terraform state files
- **DynamoDB Table:** `crm-terraform-locks` - provides state locking to prevent concurrent modifications

## Why This Exists

Terraform state files track which AWS resources are managed by Terraform. Without a remote backend:
- State files are only on one person's machine
- No protection against multiple people running `terraform apply` simultaneously
- No version history or rollback capability
- Risk of losing track of all infrastructure

## One-Time Setup

**Run this ONCE per AWS account:**

```bash
cd infra/bootstrap

# Authenticate to AWS
aws sts get-caller-identity
# Should show Account: 355437694136

# Initialize Terraform
terraform init

# Review what will be created
terraform plan
# Should show: 2 to add (S3 bucket + DynamoDB table)

# Create the backend infrastructure
terraform apply
# Type: yes

# Save the outputs
terraform output -json > backend-config.json
terraform output backend_config
```

**Expected output:**
```
state_bucket = "crm-terraform-state-355437694136"
lock_table = "crm-terraform-locks"
region = "ap-southeast-2"
```

## After Bootstrap

1. Copy the `backend "s3" { ... }` block from output
2. Add it to `infra/staging/versions.tf`
3. Run `terraform init -migrate-state` in `infra/staging/`
4. Follow instructions in `STATE_MIGRATION_GUIDE.md`

## Important Notes

- **Run this only once** - the resources have `prevent_destroy = true`
- **Cost:** ~$0.05/month (S3 storage + DynamoDB on-demand)
- **Don't delete:** Deleting these resources will break Terraform for all environments
- **Bootstrap state is local** - this directory intentionally uses local state (chicken-egg problem)

## If You Need to Destroy (Emergency Only)

```bash
# Remove lifecycle protection
# Edit main.tf and remove all "lifecycle { prevent_destroy = true }" blocks

# Then destroy
terraform destroy
```

**⚠️ WARNING:** This will orphan all Terraform state files. Only do this if you're completely rebuilding the AWS account.

## Team Access

Everyone who needs to run Terraform needs these IAM permissions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject"
      ],
      "Resource": "arn:aws:s3:::crm-terraform-state-355437694136/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::crm-terraform-state-355437694136"
    },
    {
      "Effect": "Allow",
      "Action": [
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:DeleteItem"
      ],
      "Resource": "arn:aws:dynamodb:ap-southeast-2:355437694136:table/crm-terraform-locks"
    }
  ]
}
```

## Verification

After setup, verify the backend is working:

```bash
# Check S3 bucket exists
aws s3 ls s3://crm-terraform-state-355437694136/
# Should be empty initially

# Check DynamoDB table exists
aws dynamodb describe-table \
  --table-name crm-terraform-locks \
  --region ap-southeast-2 \
  --query 'Table.[TableName,TableStatus,BillingModeSummary.BillingMode]'
# Should show: ["crm-terraform-locks", "ACTIVE", "PAY_PER_REQUEST"]
```

## State File Location

After migration, Terraform state files will be organized:

```
s3://crm-terraform-state-355437694136/
  └── staging/
      └── terraform.tfstate
  └── production/           # future
      └── terraform.tfstate
```

Each environment has its own state file path (the `key` parameter in backend config).

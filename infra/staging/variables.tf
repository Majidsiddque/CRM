variable "region" {
  type        = string
  default     = "ap-south-1" # Mumbai
  description = "AWS region."
}

variable "name" {
  type        = string
  default     = "crm-staging"
  description = "Prefix for every resource."
}

variable "github_repo" {
  type        = string
  description = "GitHub repository allowed to deploy, as owner/name, e.g. acme/CRM."
}

variable "create_github_oidc_provider" {
  type        = bool
  default     = true
  description = "Set false if this AWS account already has the token.actions.githubusercontent.com OIDC provider."
}

variable "budget_emails" {
  type        = list(string)
  description = "Who gets budget alert emails."
}

variable "monthly_budget_usd" {
  type        = number
  default     = 30
  description = "Monthly cost limit for the whole account/staging in USD."
}

variable "desired_count" {
  type        = number
  default     = 1
  description = "Number of backend containers. Set 0 to pause staging and stop its cost."
}

variable "cpu" {
  type    = number
  default = 256
}

variable "memory" {
  type    = number
  default = 512
}

variable "application_db_secret_arn" {
  type        = string
  default     = ""
  description = "AWS Secrets Manager or SSM Parameter Store ARN containing DATABASE_URL (app_user) for the backend ECS task."

  validation {
    condition     = var.application_db_secret_arn == "" || can(regex("^arn:aws:(secretsmanager|ssm):[a-z0-9-]+:[0-9]{12}:(secret|parameter)/.+", var.application_db_secret_arn))
    error_message = "application_db_secret_arn must be empty or a valid AWS Secrets Manager or SSM Parameter Store ARN."
  }
}

variable "application_db_secret_kms_key_arn" {
  type        = string
  default     = ""
  description = "Optional customer-managed KMS key ARN used to encrypt the application database secret. When empty, the AWS-managed default key is assumed."

  validation {
    condition     = var.application_db_secret_kms_key_arn == "" || can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/.+", var.application_db_secret_kms_key_arn))
    error_message = "application_db_secret_kms_key_arn must be empty or a valid AWS KMS key ARN."
  }
}

variable "migration_db_secret_arn" {
  type        = string
  default     = ""
  description = "AWS Secrets Manager or SSM Parameter Store ARN containing MIGRATION_DATABASE_URL. The dedicated migration ECS task definition and execution role are created only when this ARN is set."

  validation {
    condition     = var.migration_db_secret_arn == "" || can(regex("^arn:aws:(secretsmanager|ssm):[a-z0-9-]+:[0-9]{12}:(secret|parameter)/.+", var.migration_db_secret_arn))
    error_message = "migration_db_secret_arn must be empty or a valid AWS Secrets Manager or SSM Parameter Store ARN."
  }
}

variable "migration_db_secret_kms_key_arn" {
  type        = string
  default     = ""
  description = "Optional customer-managed KMS key ARN used to encrypt the migration database secret. When empty, the AWS-managed default key is assumed."

  validation {
    condition     = var.migration_db_secret_kms_key_arn == "" || can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/.+", var.migration_db_secret_kms_key_arn))
    error_message = "migration_db_secret_kms_key_arn must be empty or a valid AWS KMS key ARN."
  }
}

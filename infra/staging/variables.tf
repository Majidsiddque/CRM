variable "region" {
  type        = string
  default     = "ap-southeast-2" # Sydney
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

variable "database_instance_class" {
  type        = string
  default     = "db.t4g.micro"
  description = "Small, single-AZ PostgreSQL instance for staging."
}

variable "database_allocated_storage_gib" {
  type        = number
  default     = 20
  description = "Initial encrypted staging database storage in GiB."
}

variable "storage_limit_bytes" {
  type        = number
  default     = 52428800
  description = "Application storage quota; defaults to 50 MiB."
}

variable "job_max_attempts" {
  type        = number
  default     = 3
  description = "Maximum attempts before a queue job enters failed_jobs."
}

variable "application_db_secret_arn" {
  type        = string
  default     = ""
  description = "Optional external AWS Secrets Manager or SSM Parameter Store ARN containing DATABASE_URL (app_user). Defaults to the Terraform-managed staging secret."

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

variable "auth_db_secret_arn" {
  type        = string
  default     = ""
  description = "Optional external AWS Secrets Manager or SSM Parameter Store ARN containing AUTH_DATABASE_URL (auth_app_user). Defaults to the Terraform-managed staging secret."

  validation {
    condition     = var.auth_db_secret_arn == "" || can(regex("^arn:aws:(secretsmanager|ssm):[a-z0-9-]+:[0-9]{12}:(secret|parameter)/.+", var.auth_db_secret_arn))
    error_message = "auth_db_secret_arn must be empty or a valid AWS Secrets Manager or SSM Parameter Store ARN."
  }
}

variable "auth_db_secret_kms_key_arn" {
  type        = string
  default     = ""
  description = "Optional customer-managed KMS key ARN used to encrypt AUTH_DATABASE_URL. When empty, the AWS-managed default key is assumed."

  validation {
    condition     = var.auth_db_secret_kms_key_arn == "" || can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/.+", var.auth_db_secret_kms_key_arn))
    error_message = "auth_db_secret_kms_key_arn must be empty or a valid AWS KMS key ARN."
  }
}

variable "auth_jwt_secret_arn" {
  type        = string
  default     = ""
  description = "Optional external AWS Secrets Manager or SSM Parameter Store ARN containing AUTH_JWT_SECRET (>=32 random bytes). Defaults to the Terraform-managed staging secret."

  validation {
    condition     = var.auth_jwt_secret_arn == "" || can(regex("^arn:aws:(secretsmanager|ssm):[a-z0-9-]+:[0-9]{12}:(secret|parameter)/.+", var.auth_jwt_secret_arn))
    error_message = "auth_jwt_secret_arn must be empty or a valid AWS Secrets Manager or SSM Parameter Store ARN."
  }
}

variable "auth_jwt_secret_kms_key_arn" {
  type        = string
  default     = ""
  description = "Optional customer-managed KMS key ARN used to encrypt AUTH_JWT_SECRET. When empty, the AWS-managed default key is assumed."

  validation {
    condition     = var.auth_jwt_secret_kms_key_arn == "" || can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/.+", var.auth_jwt_secret_kms_key_arn))
    error_message = "auth_jwt_secret_kms_key_arn must be empty or a valid AWS KMS key ARN."
  }
}

variable "auth_jwt_issuer" {
  type        = string
  default     = "crm-api"
  description = "Expected JWT issuer (iss) claim for staging authentication."
}

variable "auth_jwt_audience" {
  type        = string
  default     = "crm-client"
  description = "Expected JWT audience (aud) claim for staging authentication."
}

variable "whatsapp_phone_number_id" {
  type        = string
  default     = ""
  description = "Meta WhatsApp Phone Number ID (identifier only; not a credential)."
}

variable "whatsapp_graph_api_version" {
  type        = string
  default     = "v27.0"
  description = "Meta WhatsApp Cloud API version used by the messaging experiment."
}

variable "error_tracking_endpoint" {
  type        = string
  default     = ""
  description = "HTTPS JSON event collector for request/error events. Empty disables external reporting while structured CloudWatch logs remain enabled."
  validation {
    condition     = var.error_tracking_endpoint == "" || can(regex("^https://", var.error_tracking_endpoint))
    error_message = "error_tracking_endpoint must be empty or an HTTPS endpoint."
  }
}

variable "clamav_host" {
  type        = string
  default     = ""
  description = "Reachable ClamAV daemon hostname. Production uploads fail closed until configured."
}

variable "acm_certificate_arn" {
  type        = string
  description = "ARN of the ISSUED AWS Certificate Manager (ACM) certificate in the staging region for the HTTPS ALB listener."

  validation {
    condition     = can(regex("^arn:aws:acm:[a-z0-9-]+:[0-9]{12}:certificate/[A-Za-z0-9-]+$", var.acm_certificate_arn))
    error_message = "acm_certificate_arn must be a valid AWS Certificate Manager certificate ARN."
  }
}

variable "alb_ssl_policy" {
  type        = string
  default     = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  description = "TLS security policy for the HTTPS ALB listener (TLS 1.3 + TLS 1.2)."

  validation {
    condition     = startswith(var.alb_ssl_policy, "ELBSecurityPolicy-TLS13-")
    error_message = "alb_ssl_policy must be a modern AWS TLS 1.3 security policy (ELBSecurityPolicy-TLS13-*)."
  }
}

variable "auth_allowed_origins" {
  type        = list(string)
  description = "Explicit HTTPS origins allowed for authenticated browser refresh/logout CSRF validation (no wildcards, e.g. [\"https://staging.crm.example.com\"])."

  validation {
    condition     = length(var.auth_allowed_origins) > 0 && alltrue([for o in var.auth_allowed_origins : can(regex("^https://[A-Za-z0-9.-]+(:[0-9]+)?$", o)) && !strcontains(o, "*")])
    error_message = "auth_allowed_origins must contain at least one explicit https:// origin without wildcards or trailing paths."
  }
}

variable "migration_db_secret_arn" {
  type        = string
  default     = ""
  description = "Optional external AWS Secrets Manager or SSM Parameter Store ARN containing MIGRATION_DATABASE_URL (legacy/external RDS mode)."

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

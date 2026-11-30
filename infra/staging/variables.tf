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

output "health_check_url" {
  value       = "${var.auth_allowed_origins[0]}/health"
  description = "HTTPS health check URL. Should answer {\"status\":\"running\"} once DNS points to alb_dns_name."
}

output "alb_dns_name" {
  value       = aws_lb.backend.dns_name
  description = "ALB DNS name for creating the staging domain CNAME or Route 53 Alias record."
}

output "alb_zone_id" {
  value       = aws_lb.backend.zone_id
  description = "ALB hosted zone ID for Route 53 Alias records."
}

output "github_deploy_role_arn" {
  value       = aws_iam_role.github_deploy.arn
  description = "Save as the GitHub repository variable AWS_ROLE_ARN."
}

output "region" {
  value = var.region
}

output "ecr_repository" {
  value = aws_ecr_repository.backend.name
}

output "s3_bucket_name" {
  value       = aws_s3_bucket.videos.bucket
  description = "Private staging video bucket; the ECS task role is scoped to videos/*."
}

output "database_endpoint" {
  value       = aws_db_instance.staging.address
  description = "Private RDS endpoint; reachable only from staging ECS security groups."
}

output "rds_master_secret_arn" {
  value       = aws_db_instance.staging.master_user_secret[0].secret_arn
  description = "AWS-managed RDS master secret, used only by the one-off migration task."
}

output "database_url_secret_arn" {
  value = aws_secretsmanager_secret.database_url.arn
}

output "auth_database_url_secret_arn" {
  value = aws_secretsmanager_secret.auth_database_url.arn
}

output "auth_jwt_secret_arn" {
  value = aws_secretsmanager_secret.auth_jwt_secret.arn
}

output "ops_token_secret_arn" {
  value = aws_secretsmanager_secret.ops_token.arn
}

output "razorpay_test_secret_arns" {
  value = {
    key_id         = aws_secretsmanager_secret.razorpay_key_id.arn
    key_secret     = aws_secretsmanager_secret.razorpay_key_secret.arn
    webhook_secret = aws_secretsmanager_secret.razorpay_webhook_secret.arn
  }
}

output "migration_task_definition_family" {
  value = aws_ecs_task_definition.database_migration.family
}

output "storage_limit_bytes" {
  value = var.storage_limit_bytes
}

output "job_max_attempts" {
  value = var.job_max_attempts
}

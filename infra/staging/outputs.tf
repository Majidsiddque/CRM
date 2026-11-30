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

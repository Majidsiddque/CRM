resource "aws_iam_role" "migrator" {
  name               = "${var.name}-db-migrator"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

data "aws_iam_policy_document" "migrator_secrets" {
  statement {
    sid       = "ReadRdsManagedMasterSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_db_instance.staging.master_user_secret[0].secret_arn]
  }
  statement {
    sid     = "WriteRestrictedApplicationDatabaseUrls"
    actions = ["secretsmanager:PutSecretValue"]
    resources = [
      aws_secretsmanager_secret.database_url.arn,
      aws_secretsmanager_secret.auth_database_url.arn,
    ]
  }
  statement {
    sid     = "CheckApplicationDatabaseUrlInitialization"
    actions = ["secretsmanager:DescribeSecret"]
    resources = [
      aws_secretsmanager_secret.database_url.arn,
      aws_secretsmanager_secret.auth_database_url.arn,
    ]
  }
}

resource "aws_iam_role_policy" "migrator_secrets" {
  name   = "${var.name}-db-migrator-secrets"
  role   = aws_iam_role.migrator.id
  policy = data.aws_iam_policy_document.migrator_secrets.json
}

resource "aws_ecs_task_definition" "database_migration" {
  family                   = "${var.name}-db-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.cpu
  memory                   = var.memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.migrator.arn

  container_definitions = jsonencode([{
    name      = "database-migration"
    image     = "${aws_ecr_repository.backend.repository_url}:bootstrap"
    essential = true
    command   = ["node", "dist/migrate-staging.js"]
    environment = [
      { name = "AWS_REGION", value = var.region },
      { name = "DB_HOST", value = aws_db_instance.staging.address },
      { name = "RDS_CA_CERT_PATH", value = "/app/rds-global-bundle.pem" },
      { name = "RDS_MASTER_SECRET_ARN", value = aws_db_instance.staging.master_user_secret[0].secret_arn },
      { name = "DATABASE_URL_SECRET_ARN", value = aws_secretsmanager_secret.database_url.arn },
      { name = "AUTH_DATABASE_URL_SECRET_ARN", value = aws_secretsmanager_secret.auth_database_url.arn },
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.backend.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "db-migration"
      }
    }
  }])
}

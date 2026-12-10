data "aws_caller_identity" "me" {}

# ---- Network: use the default VPC (no NAT gateway = no hourly NAT cost) ----
data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
}

# ---- Image registry ----
resource "aws_ecr_repository" "backend" {
  name                 = "${var.name}-backend"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = true
  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "backend" {
  repository = aws_ecr_repository.backend.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 10 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 10
      }
      action = { type = "expire" }
    }]
  })
}

resource "aws_cloudwatch_log_group" "backend" {
  name              = "/ecs/${var.name}-backend"
  retention_in_days = 14
}

# ---- Security groups ----
resource "aws_security_group" "alb" {
  name        = "${var.name}-alb"
  description = "Public HTTP (redirect) and HTTPS into the load balancer"
  vpc_id      = data.aws_vpc.default.id

  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "backend" {
  name        = "${var.name}-backend"
  description = "Only the load balancer can reach the backend"
  vpc_id      = data.aws_vpc.default.id

  ingress {
    from_port       = 3000
    to_port         = 3000
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# ---- Load balancer with the health check ----
resource "aws_lb" "backend" {
  name               = "${var.name}-alb"
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = data.aws_subnets.default.ids
}

resource "aws_lb_target_group" "backend" {
  name        = "${var.name}-tg"
  port        = 3000
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = data.aws_vpc.default.id

  deregistration_delay = 10

  health_check {
    path                = "/health"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.backend.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.backend.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = var.alb_ssl_policy
  certificate_arn   = var.acm_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.backend.arn
  }
}

# ---- ECS Fargate ----
resource "aws_ecs_cluster" "this" {
  name = var.name
}

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.me.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:ecs:${var.region}:${data.aws_caller_identity.me.account_id}:*"]
    }
  }
}

resource "aws_iam_role" "task_execution" {
  name               = "${var.name}-task-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "task_execution" {
  role       = aws_iam_role.task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "application_secret_read" {
  count = var.application_db_secret_arn != "" ? 1 : 0

  statement {
    actions = startswith(var.application_db_secret_arn, "arn:aws:ssm:") ? [
      "ssm:GetParameters",
      "ssm:GetParameter",
      ] : [
      "secretsmanager:GetSecretValue",
    ]
    resources = [var.application_db_secret_arn]
  }

  dynamic "statement" {
    for_each = var.application_db_secret_kms_key_arn != "" ? [1] : []
    content {
      actions   = ["kms:Decrypt"]
      resources = [var.application_db_secret_kms_key_arn]
    }
  }
}

resource "aws_iam_role_policy" "application_secret_read" {
  count  = var.application_db_secret_arn != "" ? 1 : 0
  name   = "${var.name}-application-secret-read"
  role   = aws_iam_role.task_execution.id
  policy = data.aws_iam_policy_document.application_secret_read[0].json
}

data "aws_iam_policy_document" "auth_db_secret_read" {
  count = var.auth_db_secret_arn != "" ? 1 : 0

  statement {
    actions = startswith(var.auth_db_secret_arn, "arn:aws:ssm:") ? [
      "ssm:GetParameters",
      "ssm:GetParameter",
      ] : [
      "secretsmanager:GetSecretValue",
    ]
    resources = [var.auth_db_secret_arn]
  }

  dynamic "statement" {
    for_each = var.auth_db_secret_kms_key_arn != "" ? [1] : []
    content {
      actions   = ["kms:Decrypt"]
      resources = [var.auth_db_secret_kms_key_arn]
    }
  }
}

resource "aws_iam_role_policy" "auth_db_secret_read" {
  count  = var.auth_db_secret_arn != "" ? 1 : 0
  name   = "${var.name}-auth-db-secret-read"
  role   = aws_iam_role.task_execution.id
  policy = data.aws_iam_policy_document.auth_db_secret_read[0].json
}

data "aws_iam_policy_document" "auth_jwt_secret_read" {
  count = var.auth_jwt_secret_arn != "" ? 1 : 0

  statement {
    actions = startswith(var.auth_jwt_secret_arn, "arn:aws:ssm:") ? [
      "ssm:GetParameters",
      "ssm:GetParameter",
      ] : [
      "secretsmanager:GetSecretValue",
    ]
    resources = [var.auth_jwt_secret_arn]
  }

  dynamic "statement" {
    for_each = var.auth_jwt_secret_kms_key_arn != "" ? [1] : []
    content {
      actions   = ["kms:Decrypt"]
      resources = [var.auth_jwt_secret_kms_key_arn]
    }
  }
}

resource "aws_iam_role_policy" "auth_jwt_secret_read" {
  count  = var.auth_jwt_secret_arn != "" ? 1 : 0
  name   = "${var.name}-auth-jwt-secret-read"
  role   = aws_iam_role.task_execution.id
  policy = data.aws_iam_policy_document.auth_jwt_secret_read[0].json
}

# Dedicated execution role for the one-off migration task. Isolates
# MIGRATION_DATABASE_URL secret access away from the backend web execution role.
resource "aws_iam_role" "migrate_task_execution" {
  count              = var.migration_db_secret_arn != "" ? 1 : 0
  name               = "${var.name}-migrate-task-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "migrate_task_execution" {
  count      = var.migration_db_secret_arn != "" ? 1 : 0
  role       = aws_iam_role.migrate_task_execution[0].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "migration_secret_read" {
  count = var.migration_db_secret_arn != "" ? 1 : 0

  statement {
    actions = startswith(var.migration_db_secret_arn, "arn:aws:ssm:") ? [
      "ssm:GetParameters",
      "ssm:GetParameter",
      ] : [
      "secretsmanager:GetSecretValue",
    ]
    resources = [var.migration_db_secret_arn]
  }

  dynamic "statement" {
    for_each = var.migration_db_secret_kms_key_arn != "" ? [1] : []
    content {
      actions   = ["kms:Decrypt"]
      resources = [var.migration_db_secret_kms_key_arn]
    }
  }
}

resource "aws_iam_role_policy" "migration_secret_read" {
  count  = var.migration_db_secret_arn != "" ? 1 : 0
  name   = "${var.name}-migration-secret-read"
  role   = aws_iam_role.migrate_task_execution[0].id
  policy = data.aws_iam_policy_document.migration_secret_read[0].json
}

resource "aws_iam_role" "task" {
  name               = "${var.name}-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

# First task definition. The image tag "bootstrap" does not exist yet, so the
# first containers fail to start until the GitHub deploy pushes a real image
# and registers a new revision. After that, deploys own the task definition.
resource "aws_ecs_task_definition" "backend" {
  family                   = "${var.name}-backend"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.cpu
  memory                   = var.memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([merge(
    {
      name         = "backend"
      image        = "${aws_ecr_repository.backend.repository_url}:bootstrap"
      essential    = true
      portMappings = [{ containerPort = 3000, protocol = "tcp" }]
      environment = [
        { name = "PORT", value = "3000" },
        { name = "NODE_ENV", value = "production" },
        { name = "AUTH_ALLOWED_ORIGINS", value = join(",", var.auth_allowed_origins) },
        { name = "AUTH_JWT_ISSUER", value = var.auth_jwt_issuer },
        { name = "AUTH_JWT_AUDIENCE", value = var.auth_jwt_audience },
        { name = "WHATSAPP_GRAPH_API_VERSION", value = var.whatsapp_graph_api_version },
        { name = "ERROR_TRACKING_ENDPOINT", value = var.error_tracking_endpoint },
        { name = "CLAMAV_HOST", value = var.clamav_host },
        { name = "CLAMAV_PORT", value = "3310" },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.backend.name
          awslogs-region        = var.region
          awslogs-stream-prefix = "backend"
        }
      }
    },
    {
      secrets = concat(
        [{
          name      = "ATTENDANCE_DEVICE_TOKEN"
          valueFrom = aws_secretsmanager_secret.attendance_device_token.arn
        }],
        [{
          name      = "WHATSAPP_ACCESS_TOKEN"
          valueFrom = "${aws_secretsmanager_secret.whatsapp_credentials.arn}:WHATSAPP_ACCESS_TOKEN::"
          }, {
          name      = "WHATSAPP_PHONE_NUMBER_ID"
          valueFrom = "${aws_secretsmanager_secret.whatsapp_credentials.arn}:WHATSAPP_PHONE_NUMBER_ID::"
          }, {
          name      = "WHATSAPP_WEBHOOK_VERIFY_TOKEN"
          valueFrom = "${aws_secretsmanager_secret.whatsapp_credentials.arn}:WHATSAPP_WEBHOOK_VERIFY_TOKEN::"
          }, {
          name      = "META_APP_SECRET"
          valueFrom = "${aws_secretsmanager_secret.whatsapp_credentials.arn}:META_APP_SECRET::"
          }, {
          name      = "ERROR_TRACKING_TOKEN"
          valueFrom = aws_secretsmanager_secret.error_tracking_token.arn
        }],
        var.application_db_secret_arn != "" ? [{
          name      = "DATABASE_URL"
          valueFrom = var.application_db_secret_arn
        }] : [],
        var.auth_db_secret_arn != "" ? [{
          name      = "AUTH_DATABASE_URL"
          valueFrom = var.auth_db_secret_arn
        }] : [],
        var.auth_jwt_secret_arn != "" ? [{
          name      = "AUTH_JWT_SECRET"
          valueFrom = var.auth_jwt_secret_arn
        }] : [],
      )
    },
  )])

  lifecycle {
    ignore_changes = [container_definitions]
  }
}

# Dedicated one-off migration task definition. Provisioned ONLY when
# migration_db_secret_arn is configured so an incomplete task definition without
# MIGRATION_DATABASE_URL can never exist. Uses the dedicated migration execution
# role (isolated from backend web replicas) and runs `node scripts/run-migrations.mjs`.
resource "aws_ecs_task_definition" "migrate" {
  count                    = var.migration_db_secret_arn != "" ? 1 : 0
  family                   = "${var.name}-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.cpu
  memory                   = var.memory
  execution_role_arn       = aws_iam_role.migrate_task_execution[0].arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name      = "migrate"
    image     = "${aws_ecr_repository.backend.repository_url}:bootstrap"
    essential = true
    command   = ["node", "scripts/run-migrations.mjs"]
    secrets = [{
      name      = "MIGRATION_DATABASE_URL"
      valueFrom = var.migration_db_secret_arn
    }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.backend.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "migrate"
      }
    }
  }])

  lifecycle {
    ignore_changes = [container_definitions]
  }
}

resource "aws_ecs_service" "backend" {
  name            = "${var.name}-backend"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.backend.arn
  desired_count   = var.desired_count
  launch_type     = "FARGATE"

  health_check_grace_period_seconds = 30

  network_configuration {
    subnets          = data.aws_subnets.default.ids
    security_groups  = [aws_security_group.backend.id]
    assign_public_ip = true # public subnet, no NAT; only the ALB can reach port 3000
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.backend.arn
    container_name   = "backend"
    container_port   = 3000
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # GitHub deploys register new task definition revisions.
  lifecycle {
    ignore_changes = [task_definition]
  }

  depends_on = [aws_lb_listener.http, aws_lb_listener.https]
}

# ---- GitHub Actions deploys with short-lived credentials (no stored AWS keys) ----
resource "aws_iam_openid_connect_provider" "github" {
  count          = var.create_github_oidc_provider ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
  # AWS validates GitHub's certificate chain itself; the value is required by the API.
  thumbprint_list = ["6938fd4d98bab03faadb97b34396831e3780aea1"]
}

locals {
  oidc_arn = var.create_github_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : "arn:aws:iam::${data.aws_caller_identity.me.account_id}:oidc-provider/token.actions.githubusercontent.com"
}

data "aws_iam_policy_document" "github_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.oidc_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    # Only the main branch of this repository can deploy.
    # GitHub now puts permanent owner/repo ID numbers into the token subject,
    # so both the plain and the ID-qualified forms are allowed.
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values = [
        "repo:${var.github_repo}:ref:refs/heads/main",
        "repo:Majidsiddque@160457361/CRM@1471247105:ref:refs/heads/main",
      ]
    }
  }
}

resource "aws_iam_role" "github_deploy" {
  name               = "${var.name}-github-deploy"
  assume_role_policy = data.aws_iam_policy_document.github_assume.json
}

data "aws_iam_policy_document" "github_deploy" {
  statement {
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    actions = [
      "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload",
      "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart",
    ]
    resources = [aws_ecr_repository.backend.arn]
  }
  statement {
    actions   = ["ecs:DescribeClusters", "ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition", "elasticloadbalancing:DescribeLoadBalancers"]
    resources = ["*"]
  }
  statement {
    actions   = ["ecs:UpdateService", "ecs:DescribeServices"]
    resources = [aws_ecs_service.backend.id]
  }
  statement {
    actions   = ["ecs:RunTask"]
    resources = ["arn:aws:ecs:${var.region}:${data.aws_caller_identity.me.account_id}:task-definition/${var.name}-db-migrate:*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.this.arn]
    }
  }
  statement {
    actions   = ["ecs:DescribeTasks"]
    resources = ["arn:aws:ecs:${var.region}:${data.aws_caller_identity.me.account_id}:task/${var.name}/*"]
  }
  statement {
    actions = ["iam:PassRole"]
    resources = concat(
      [aws_iam_role.task_execution.arn, aws_iam_role.task.arn, aws_iam_role.migrator.arn],
      var.migration_db_secret_arn != "" ? [aws_iam_role.migrate_task_execution[0].arn] : [],
    )
  }
  statement {
    # Metadata-only DescribeSecret to look up ARNs during ECS task registration;
    # never grants secret-value read/write or KMS decrypt to GitHub deploy.
    actions = ["secretsmanager:DescribeSecret"]
    resources = [
      aws_secretsmanager_secret.database_url.arn,
      aws_secretsmanager_secret.auth_database_url.arn,
      aws_secretsmanager_secret.auth_jwt_secret.arn,
      aws_secretsmanager_secret.ops_token.arn,
      aws_secretsmanager_secret.attendance_device_token.arn,
      aws_secretsmanager_secret.razorpay_key_id.arn,
      aws_secretsmanager_secret.razorpay_key_secret.arn,
      aws_secretsmanager_secret.razorpay_webhook_secret.arn,
      aws_secretsmanager_secret.whatsapp_credentials.arn,
      aws_secretsmanager_secret.error_tracking_token.arn,
    ]
  }
}

resource "aws_iam_role_policy" "github_deploy" {
  role   = aws_iam_role.github_deploy.id
  policy = data.aws_iam_policy_document.github_deploy.json
}

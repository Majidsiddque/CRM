import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(process.cwd());
const mainTf = readFileSync(resolve(root, 'infra/staging/main.tf'), 'utf8');
const dbTf = readFileSync(resolve(root, 'infra/staging/database.tf'), 'utf8');
const migTf = readFileSync(resolve(root, 'infra/staging/migration.tf'), 'utf8');
const varsTf = readFileSync(resolve(root, 'infra/staging/variables.tf'), 'utf8');
const ciYml = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8');
const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');

describe('staging ECS migration & HTTPS infrastructure security invariants', () => {
  it('anchors staging to ap-southeast-2 with Terraform-managed private RDS, S3, and runtime auth secrets', () => {
    expect(varsTf).toContain('default     = "ap-southeast-2"');
    expect(dbTf).toContain('resource "aws_db_instance" "staging"');
    expect(dbTf).toContain('publicly_accessible         = false');
    expect(dbTf).toContain('resource "aws_secretsmanager_secret" "database_url"');
    expect(dbTf).toContain('resource "aws_secretsmanager_secret" "auth_database_url"');
    expect(dbTf).toContain('resource "aws_secretsmanager_secret" "auth_jwt_secret"');
    expect(dbTf).toContain('resource "aws_secretsmanager_secret" "attendance_device_token"');
    expect(dbTf).toContain('resource "aws_secretsmanager_secret" "whatsapp_credentials"');
    expect(dbTf).toContain('resource "aws_secretsmanager_secret" "error_tracking_token"');
    expect(mainTf).toContain('aws_secretsmanager_secret.error_tracking_token.arn');
    expect(dbTf).toMatch(
      /data "aws_iam_policy_document" "backend_secrets"[\s\S]*?aws_secretsmanager_secret\.database_url\.arn[\s\S]*?aws_secretsmanager_secret\.auth_database_url\.arn[\s\S]*?aws_secretsmanager_secret\.auth_jwt_secret\.arn[\s\S]*?aws_secretsmanager_secret\.attendance_device_token\.arn/,
    );
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "backend"[\s\S]*?name\s*=\s*"ATTENDANCE_DEVICE_TOKEN"[\s\S]*?valueFrom\s*=\s*aws_secretsmanager_secret\.attendance_device_token\.arn/,
    );
    expect(ciYml).toContain('Task definition ${NAME}-backend is missing the required DATABASE_URL secret');
    expect(ciYml).toContain('Task definition ${NAME}-backend is missing the required AUTH_DATABASE_URL secret');
    expect(ciYml).toContain('Task definition ${NAME}-backend is missing the required AUTH_JWT_SECRET secret');
    expect(ciYml).toContain('Task definition ${NAME}-backend is missing the required ATTENDANCE_DEVICE_TOKEN secret');
    expect(ciYml).toContain('${NAME}/attendance-device-token');
    expect(ciYml).toContain('${NAME}/whatsapp-credentials');
    expect(ciYml).toContain('WHATSAPP_WEBHOOK_VERIFY_TOKEN');
    expect(mainTf).toContain('CLAMAV_HOST');
    expect(mainTf).toContain('ERROR_TRACKING_ENDPOINT');
    expect(ciYml).toContain('set -euo pipefail');
    expect(ciYml).not.toContain('skip_deployment=true');
    expect(ciYml).not.toContain('skip_deployment=false');
  });

  it('configures the unified db-migrate ECS task with RDS master read and dual runtime secret initialization', () => {
    expect(migTf).toContain('resource "aws_ecs_task_definition" "database_migration"');
    expect(migTf).toContain('family                   = "${var.name}-db-migrate"');
    expect(migTf).toContain('command   = ["node", "dist/migrate-staging.js"]');
    expect(migTf).toContain('DATABASE_URL_SECRET_ARN');
    expect(migTf).toContain('AUTH_DATABASE_URL_SECRET_ARN');
    expect(migTf).not.toContain('auth_jwt_secret');
  });

  it('keeps GitHub deploy role least-privileged without GetSecretValue, PutSecretValue, or KMS decrypt', () => {
    const deployPolicyStart = mainTf.indexOf('data "aws_iam_policy_document" "github_deploy"');
    expect(deployPolicyStart).toBeGreaterThan(-1);
    const deployPolicyBlock = mainTf.slice(deployPolicyStart);

    expect(deployPolicyBlock).toContain('ecs:RunTask');
    expect(deployPolicyBlock).toContain('ecs:cluster');
    expect(deployPolicyBlock).toContain('ecs:DescribeTasks');
    expect(deployPolicyBlock).toContain('ecs:DescribeClusters');
    expect(deployPolicyBlock).toContain('aws_iam_role.migrator.arn');
    expect(deployPolicyBlock).not.toContain('secretsmanager:GetSecretValue');
    expect(deployPolicyBlock).not.toContain('secretsmanager:PutSecretValue');
    expect(deployPolicyBlock).not.toContain('ssm:GetParameter');
    expect(deployPolicyBlock).not.toContain('kms:');
  });

  it('enforces pre-deploy migration ordering, RDS CA bundle, and numbered migrations in Docker & CI', () => {
    const migrateRegisterIdx = ciYml.indexOf('Register migration task definition revision');
    const migrateRunIdx = ciYml.indexOf('Run one-off staging database migration task');
    const deployIdx = ciYml.indexOf('Deploy to ECS and wait until stable');

    expect(migrateRegisterIdx).toBeGreaterThan(-1);
    expect(migrateRunIdx).toBeGreaterThan(migrateRegisterIdx);
    expect(deployIdx).toBeGreaterThan(migrateRunIdx);
    expect(ciYml).toContain('aws ecs wait tasks-stopped');
    expect(ciYml).toContain('if [ "$EXIT_CODE" != "0" ]');
    expect(ciYml).toContain('terraform validate');
    expect(ciYml).toContain('npm run test:all');
    expect(dockerfile).toContain('/app/rds-global-bundle.pem');
    expect(dockerfile).toContain('COPY --from=build /app/db ./db');
    expect(dockerfile).toContain('COPY scripts/run-migrations.mjs ./scripts/run-migrations.mjs');
  });

  it('enforces HTTPS ALB listener, HTTP->HTTPS redirect, ALB-only backend SG, NODE_ENV=production, and explicit HTTPS origins', () => {
    expect(varsTf).toContain('variable "acm_certificate_arn"');
    expect(varsTf).toContain('variable "alb_ssl_policy"');
    expect(varsTf).toContain('ELBSecurityPolicy-TLS13-1-2-2021-06');
    expect(varsTf).toContain('variable "auth_allowed_origins"');
    expect(varsTf).toContain('!strcontains(o, "*")');

    expect(mainTf).toMatch(
      /resource "aws_lb_listener" "http"[\s\S]*?type\s*=\s*"redirect"[\s\S]*?port\s*=\s*"443"[\s\S]*?protocol\s*=\s*"HTTPS"[\s\S]*?status_code\s*=\s*"HTTP_301"/,
    );
    expect(mainTf).toMatch(
      /resource "aws_lb_listener" "https"[\s\S]*?port\s*=\s*443[\s\S]*?protocol\s*=\s*"HTTPS"[\s\S]*?ssl_policy\s*=\s*var\.alb_ssl_policy[\s\S]*?certificate_arn\s*=\s*var\.acm_certificate_arn/,
    );
    expect(mainTf).toMatch(
      /resource "aws_security_group" "backend"[\s\S]*?from_port\s*=\s*3000[\s\S]*?to_port\s*=\s*3000[\s\S]*?security_groups\s*=\s*\[aws_security_group\.alb\.id\]/,
    );
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "backend"[\s\S]*?name\s*=\s*"NODE_ENV",\s*value\s*=\s*"production"/,
    );
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "backend"[\s\S]*?name\s*=\s*"AUTH_ALLOWED_ORIGINS",\s*value\s*=\s*join\(",", var\.auth_allowed_origins\)/,
    );

    expect(ciYml).toContain('Task definition ${NAME}-backend is missing NODE_ENV=production');
    expect(ciYml).toContain('Task definition ${NAME}-backend is missing an explicit HTTPS AUTH_ALLOWED_ORIGINS value');
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(process.cwd());
const mainTf = readFileSync(resolve(root, 'infra/staging/main.tf'), 'utf8');
const varsTf = readFileSync(resolve(root, 'infra/staging/variables.tf'), 'utf8');
const ciYml = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8');
const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');

describe('staging ECS migration infrastructure security invariants', () => {
  it('injects DATABASE_URL into backend task definition with dedicated backend execution role and optional KMS', () => {
    expect(varsTf).toContain('variable "application_db_secret_arn"');
    expect(varsTf).toContain('variable "application_db_secret_kms_key_arn"');
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "backend"[\s\S]*?name\s*=\s*"DATABASE_URL"[\s\S]*?valueFrom\s*=\s*var\.application_db_secret_arn/,
    );
    expect(mainTf).toMatch(
      /resource "aws_iam_role_policy" "application_secret_read"[\s\S]*?role\s*=\s*aws_iam_role\.task_execution\.id/,
    );
    expect(mainTf).toMatch(
      /data "aws_iam_policy_document" "application_secret_read"[\s\S]*?for_each\s*=\s*var\.application_db_secret_kms_key_arn != "" \? \[1\] : \[\][\s\S]*?actions\s*=\s*\["kms:Decrypt"\][\s\S]*?resources\s*=\s*\[var\.application_db_secret_kms_key_arn\]/,
    );
    expect(ciYml).toContain('Task definition ${NAME}-backend is missing the required DATABASE_URL secret');
    expect(varsTf).toContain('variable "auth_db_secret_arn"');
    expect(varsTf).toContain('variable "auth_db_secret_kms_key_arn"');
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "backend"[\s\S]*?name\s*=\s*"AUTH_DATABASE_URL"[\s\S]*?valueFrom\s*=\s*var\.auth_db_secret_arn/,
    );
    expect(mainTf).toMatch(
      /resource "aws_iam_role_policy" "auth_db_secret_read"[\s\S]*?role\s*=\s*aws_iam_role\.task_execution\.id/,
    );
    expect(ciYml).toContain('Task definition ${NAME}-backend is missing the required AUTH_DATABASE_URL secret');
    expect(varsTf).toContain('variable "auth_jwt_secret_arn"');
    expect(varsTf).toContain('variable "auth_jwt_secret_kms_key_arn"');
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "backend"[\s\S]*?name\s*=\s*"AUTH_JWT_SECRET"[\s\S]*?valueFrom\s*=\s*var\.auth_jwt_secret_arn/,
    );
    expect(mainTf).toMatch(
      /resource "aws_iam_role_policy" "auth_jwt_secret_read"[\s\S]*?role\s*=\s*aws_iam_role\.task_execution\.id/,
    );
    expect(ciYml).toContain('Task definition ${NAME}-backend is missing the required AUTH_JWT_SECRET secret');
  });

  it('provisions the migrate task definition only when migration_db_secret_arn is configured', () => {
    expect(varsTf).toContain('variable "migration_db_secret_arn"');
    expect(varsTf).toContain('validation {');
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "migrate"[\s\S]*?count\s*=\s*var\.migration_db_secret_arn != "" \? 1 : 0/,
    );
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "migrate"[\s\S]*?name\s*=\s*"MIGRATION_DATABASE_URL"[\s\S]*?valueFrom\s*=\s*var\.migration_db_secret_arn/,
    );
  });

  it('uses a dedicated migration execution role isolated from the backend execution role', () => {
    expect(mainTf).toContain('resource "aws_iam_role" "migrate_task_execution"');
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "backend"[\s\S]*?execution_role_arn\s*=\s*aws_iam_role\.task_execution\.arn/,
    );
    expect(mainTf).toMatch(
      /resource "aws_ecs_task_definition" "migrate"[\s\S]*?execution_role_arn\s*=\s*aws_iam_role\.migrate_task_execution\[0\]\.arn/,
    );
    expect(mainTf).toMatch(
      /resource "aws_iam_role_policy" "migration_secret_read"[\s\S]*?role\s*=\s*aws_iam_role\.migrate_task_execution\[0\]\.id/,
    );
  });

  it('adds conditional customer-managed KMS kms:Decrypt scoped to migration_db_secret_kms_key_arn', () => {
    expect(varsTf).toContain('variable "migration_db_secret_kms_key_arn"');
    expect(mainTf).toMatch(
      /dynamic "statement"[\s\S]*?for_each\s*=\s*var\.migration_db_secret_kms_key_arn != "" \? \[1\] : \[\][\s\S]*?actions\s*=\s*\["kms:Decrypt"\][\s\S]*?resources\s*=\s*\[var\.migration_db_secret_kms_key_arn\]/,
    );
  });

  it('keeps GitHub deploy role least-privileged without direct secret-read permissions', () => {
    const deployPolicyStart = mainTf.indexOf('data "aws_iam_policy_document" "github_deploy"');
    expect(deployPolicyStart).toBeGreaterThan(-1);
    const deployPolicyBlock = mainTf.slice(deployPolicyStart);

    expect(deployPolicyBlock).toContain('ecs:RunTask');
    expect(deployPolicyBlock).toContain('ecs:cluster');
    expect(deployPolicyBlock).toContain('ecs:DescribeTasks');
    expect(deployPolicyBlock).toContain('migrate_task_execution[0].arn');
    expect(deployPolicyBlock).not.toContain('secretsmanager:');
    expect(deployPolicyBlock).not.toContain('ssm:');
    expect(deployPolicyBlock).not.toContain('kms:');
  });

  it('enforces secret presence, task stop wait, exit-code check, and pre-deploy ordering in CI', () => {
    const migrateRegisterIdx = ciYml.indexOf('Register migration task definition revision');
    const migrateRunIdx = ciYml.indexOf('Run one-off staging database migration task');
    const deployIdx = ciYml.indexOf('Deploy to ECS and wait until stable');

    expect(migrateRegisterIdx).toBeGreaterThan(-1);
    expect(migrateRunIdx).toBeGreaterThan(migrateRegisterIdx);
    expect(deployIdx).toBeGreaterThan(migrateRunIdx);
    expect(ciYml).toContain('MIGRATION_DATABASE_URL');
    expect(ciYml).toContain('aws ecs wait tasks-stopped');
    expect(ciYml).toContain('if [ "$EXIT_CODE" != "0" ]');
    expect(dockerfile).toContain('COPY scripts/run-migrations.mjs ./scripts/run-migrations.mjs');
    expect(dockerfile).toContain('COPY db/migrations ./db/migrations');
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

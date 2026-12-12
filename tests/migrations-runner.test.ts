import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  bootstrapStagingDatabase,
  validateBootstrapConfig,
  verifyRdsOwnershipPreconditions,
} from '../scripts/bootstrap-staging-db.mjs';
import {
  listMigrationFiles,
  MIGRATION_ADVISORY_LOCK_KEY,
  runMigrations,
  sanitizeMigrationError,
  sortMigrationFiles,
} from '../scripts/run-migrations.mjs';

describe('database migration runner (ordering, locking, and safety)', () => {
  it('lists numbered migrations 001 through 017 in order and excludes _template.sql', async () => {
    const files = await listMigrationFiles();
    expect(files).toEqual([
      '001_tenant_table_helper.sql',
      '002_whatsapp_messaging_tables.sql',
      '003_message_status_events_internal_correlation.sql',
      '004_user_authentication.sql',
      '005_auth_security_definer.sql',
      '006_auth_runtime_role_and_db_authz.sql',
      '007_auth_login_challenges.sql',
      '008_auth_login_challenge_hardening.sql',
      '009_auth_progressive_login_lockout.sql',
      '010_auth_invitations.sql',
      '011_auth_invitation_acceptance.sql',
      '012_auth_password_resets.sql',
      '013_auth_password_reset_confirm.sql',
      '014_transactional_outbox.sql',
      '015_website_enquiries.sql',
      '016_crm_core.sql',
      '017_attendance_team_tasks.sql',
    ]);
    expect(files).not.toContain('_template.sql');
  });

  it('sorts migrations by numeric prefix rather than lexicographically', () => {
    expect(
      sortMigrationFiles(['10_tenth.sql', '2_second.sql', '100_hundredth.sql', '001_first.sql']),
    ).toEqual(['001_first.sql', '2_second.sql', '10_tenth.sql', '100_hundredth.sql']);
  });

  it('acquires advisory lock before checking migrations, runs on one session, and unlocks on success', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push(params ? { sql: sql.trim(), params } : { sql: sql.trim() });
        if (sql.includes('SELECT version FROM public.schema_migrations')) {
          return {
            rows: [
              { version: '001_tenant_table_helper.sql' },
              { version: '002_whatsapp_messaging_tables.sql' },
              { version: '003_message_status_events_internal_correlation.sql' },
              { version: '004_user_authentication.sql' },
              { version: '005_auth_security_definer.sql' },
              { version: '006_auth_runtime_role_and_db_authz.sql' },
              { version: '007_auth_login_challenges.sql' },
              { version: '008_auth_login_challenge_hardening.sql' },
              { version: '009_auth_progressive_login_lockout.sql' },
              { version: '010_auth_invitations.sql' },
              { version: '011_auth_invitation_acceptance.sql' },
              { version: '012_auth_password_resets.sql' },
              { version: '013_auth_password_reset_confirm.sql' },
              { version: '014_transactional_outbox.sql' },
              { version: '015_website_enquiries.sql' },
              { version: '016_crm_core.sql' },
              { version: '017_attendance_team_tasks.sql' },
            ],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn(async () => client),
      end: vi.fn(async () => undefined),
    };

    const result = await runMigrations('postgres://postgres:pw@127.0.0.1:55433/crm_test', undefined, {
      createPool: () => pool,
    });

    expect(result).toEqual({ total: 17, applied: [] });
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(queries[0]).toEqual({
      sql: 'SELECT pg_advisory_lock($1)',
      params: [MIGRATION_ADVISORY_LOCK_KEY],
    });
    expect(queries[queries.length - 1]).toEqual({
      sql: 'SELECT pg_advisory_unlock($1)',
      params: [MIGRATION_ADVISORY_LOCK_KEY],
    });
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('releases the advisory lock and rolls back when a migration fails', async () => {
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql.trim());
        if (sql.includes('SELECT version FROM public.schema_migrations')) {
          return { rows: [] };
        }
        if (sql.includes('CREATE OR REPLACE FUNCTION public.apply_tenant_table_security')) {
          throw new Error('simulated failure on postgres://postgres:LeakMe@host:5432/db');
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn(async () => client),
      end: vi.fn(async () => undefined),
    };

    await expect(
      runMigrations('postgres://postgres:pw@127.0.0.1:55433/crm_test', undefined, {
        createPool: () => pool,
      }),
    ).rejects.toThrow(/\[REDACTED_DB_URL\]/);

    expect(queries[0]).toBe('SELECT pg_advisory_lock($1)');
    expect(queries).toContain('ROLLBACK');
    expect(queries[queries.length - 1]).toBe('SELECT pg_advisory_unlock($1)');
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('fails closed when MIGRATION_DATABASE_URL is missing', async () => {
    await expect(runMigrations('')).rejects.toThrow(/MIGRATION_DATABASE_URL is required/);
  });

  it('redacts PostgreSQL connection strings from error messages', () => {
    const raw =
      'connection failed for postgres://postgres:SuperSecretPw@db.internal:5432/crm_staging and postgresql://app_user:pw2@10.0.0.5:5432/db';
    const sanitized = sanitizeMigrationError(raw);
    expect(sanitized).not.toContain('SuperSecretPw');
    expect(sanitized).not.toContain('pw2');
    expect(sanitized).toContain('[REDACTED_DB_URL]');
  });
});

describe('staging bootstrap safety and RDS ownership preconditions', () => {
  it('rejects missing URL, default change_me password, and short passwords', () => {
    expect(() => validateBootstrapConfig({})).toThrow(/MIGRATION_DATABASE_URL/);
    expect(() =>
      validateBootstrapConfig({
        MIGRATION_DATABASE_URL: 'postgres://admin:pw@rds.internal:5432/crm_staging',
        STAGING_APP_USER_PASSWORD: 'change_me',
      }),
    ).toThrow(/default development password/);
    expect(() =>
      validateBootstrapConfig({
        MIGRATION_DATABASE_URL: 'postgres://admin:pw@rds.internal:5432/crm_staging',
        STAGING_APP_USER_PASSWORD: 'short',
      }),
    ).toThrow(/at least 16 characters/);

    const valid = validateBootstrapConfig({
      MIGRATION_DATABASE_URL: 'postgres://admin:pw@rds.internal:5432/crm_staging',
      STAGING_APP_USER_PASSWORD: 'A-Strong-Random-Staging-Password-2026!',
      STAGING_AUTH_APP_USER_PASSWORD: 'A-Distinct-Auth-Staging-Password-2026!',
    });
    expect(valid.databaseName).toBe('crm_staging');

    // Rejects identical app_user and auth_app_user passwords
    expect(() =>
      validateBootstrapConfig({
        MIGRATION_DATABASE_URL: 'postgres://admin:pw@rds.internal:5432/crm_staging',
        STAGING_APP_USER_PASSWORD: 'Same-Strong-Password-2026!',
        STAGING_AUTH_APP_USER_PASSWORD: 'Same-Strong-Password-2026!',
      }),
    ).toThrow(/must be distinct/);
  });

  it('verifies RDS ownership preconditions and blocks insecure role grants', async () => {
    const okClient = {
      query: vi.fn(async () => ({
        rows: [
          {
            migration_role: 'rds_admin',
            migration_role_is_member: true,
            app_user_is_member: false,
            lookup_is_super: false,
            lookup_bypassrls: false,
            lookup_can_login: false,
            migration_role_is_auth_member: true,
            app_user_is_auth_member: false,
            auth_is_super: false,
            auth_bypassrls: false,
            auth_can_login: false,
          },
        ],
      })),
    };
    await expect(verifyRdsOwnershipPreconditions(okClient)).resolves.toMatchObject({
      migration_role_is_member: true,
      app_user_is_member: false,
      migration_role_is_auth_member: true,
      app_user_is_auth_member: false,
    });

    const leakedAuthExecutorClient = {
      query: vi.fn(async () => ({
        rows: [
          {
            migration_role: 'rds_admin',
            migration_role_is_member: true,
            app_user_is_member: false,
            lookup_is_super: false,
            lookup_bypassrls: false,
            lookup_can_login: false,
            migration_role_is_auth_member: true,
            app_user_is_auth_member: true,
            auth_is_super: false,
            auth_bypassrls: false,
            auth_can_login: false,
          },
        ],
      })),
    };
    await expect(verifyRdsOwnershipPreconditions(leakedAuthExecutorClient)).rejects.toThrow(
      /app_user must NEVER be a member of auth_executor/,
    );

    const missingMembershipClient = {
      query: vi.fn(async () => ({
        rows: [
          {
            migration_role: 'rds_admin',
            migration_role_is_member: false,
            app_user_is_member: false,
            lookup_is_super: false,
            lookup_bypassrls: false,
            lookup_can_login: false,
          },
        ],
      })),
    };
    await expect(verifyRdsOwnershipPreconditions(missingMembershipClient)).rejects.toThrow(
      /not a member of whatsapp_lookup_executor/,
    );

    const leakedAppUserClient = {
      query: vi.fn(async () => ({
        rows: [
          {
            migration_role: 'rds_admin',
            migration_role_is_member: true,
            app_user_is_member: true,
            lookup_is_super: false,
            lookup_bypassrls: false,
            lookup_can_login: false,
          },
        ],
      })),
    };
    await expect(verifyRdsOwnershipPreconditions(leakedAppUserClient)).rejects.toThrow(
      /app_user must NEVER be a member/,
    );
  });

  it('strips change_me from schema.sql, rolls back the entire bootstrap on password rotation failure, and redacts secrets', async () => {
    const executedSql: string[] = [];
    const secretPw = 'Ultra-Secret-Staging-App-Pw-2026!';
    const client = {
      query: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        if (sql.includes('ALTER ROLE app_user WITH PASSWORD')) {
          throw new Error(`simulated ALTER ROLE failure with ${secretPw}`);
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn(async () => client),
      end: vi.fn(async () => undefined),
    };

    let caught = '';
    try {
      await bootstrapStagingDatabase(
        {
          MIGRATION_DATABASE_URL: 'postgres://rds_admin:MasterSecret@rds.internal:5432/crm_staging',
          STAGING_APP_USER_PASSWORD: secretPw,
          STAGING_AUTH_APP_USER_PASSWORD: 'Distinct-Ultra-Secret-Auth-Pw-2026!',
        },
        { createPool: () => pool },
      );
    } catch (err) {
      caught = (err as Error).message;
    }

    expect(caught).toContain('Staging bootstrap failed');
    expect(caught).not.toContain(secretPw);
    expect(caught).not.toContain('MasterSecret');
    expect(executedSql[0]).toBe('BEGIN');
    // Schema SQL executed in the same transaction must never contain hardcoded change_me
    expect(executedSql[1]).not.toMatch(/PASSWORD\s+'change_me'/i);
    expect(executedSql[1]).not.toMatch(/GRANT\s+CONNECT\s+ON\s+DATABASE\s+postgres\s+TO\s+app_user/i);
    expect(executedSql).toContain('ROLLBACK');
    expect(executedSql).not.toContain('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('keeps whatsapp_lookup_executor creation idempotent across bootstrap and migration 002', () => {
    const bootstrapSrc = readFileSync(resolve(process.cwd(), 'scripts/bootstrap-staging-db.mjs'), 'utf8').replace(/\r\n/g, '\n');
    const mig002Src = readFileSync(
      resolve(process.cwd(), 'db/migrations/002_whatsapp_messaging_tables.sql'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    expect(bootstrapSrc).toContain("IF NOT EXISTS (\n          SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'whatsapp_lookup_executor'");
    expect(mig002Src).toContain("IF NOT EXISTS (\n        SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'whatsapp_lookup_executor'");
  });
});

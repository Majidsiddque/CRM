import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  isLocalDevDbUrl,
  isPlaceholderValue,
  parseEnvFile,
  prepareLocalDevEnv,
  syncLocalAuthRolePassword,
} from '../scripts/dev-bootstrap.mjs';
import { getApplicationDatabaseUrl, getAuthDatabaseUrl } from '../src/auth/authPool.js';

describe('local dev one-command bootstrap (scripts/dev-bootstrap.mjs)', () => {
  it('refuses to run when NODE_ENV=production', async () => {
    await expect(prepareLocalDevEnv({ nodeEnv: 'production' })).rejects.toThrow(
      /refuses to run when NODE_ENV=production/i,
    );
  });

  it('restricts local dev DB sync strictly to port 55432 and rejects test port 55433 or remote hosts', () => {
    expect(isLocalDevDbUrl('postgres://postgres:pg@127.0.0.1:55432/postgres')).toBe(true);
    expect(isLocalDevDbUrl('postgresql://auth_app_user:secret@localhost:55432/postgres')).toBe(true);
    expect(isLocalDevDbUrl('postgres://postgres:pg@127.0.0.1:55433/crm_test')).toBe(false);
    expect(isLocalDevDbUrl('postgres://postgres:pg@127.0.0.1:55433/postgres')).toBe(false);
    expect(isLocalDevDbUrl('postgres://postgres:pg@rds.example.com:5432/postgres')).toBe(false);
    expect(isPlaceholderValue('replace_with_distinct_auth_password')).toBe(true);
    expect(isPlaceholderValue('real-random-secret-value')).toBe(false);
  });

  it('provisions distinct random local secrets once and preserves them on repeated runs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crm-dev-boot-'));
    try {
      const envPath = join(dir, '.env');
      const examplePath = join(dir, '.env.example');
      await writeFile(
        examplePath,
        [
          'DATABASE_URL=postgres://app_user:change_me@127.0.0.1:55432/postgres',
          'AUTH_DATABASE_URL=postgres://auth_app_user:replace_with_distinct_auth_password@127.0.0.1:55432/postgres',
          'AUTH_JWT_SECRET=',
          'OPS_TOKEN=replace_with_a_long_random_secret',
        ].join('\n') + '\n',
        'utf8',
      );

      const run1 = await prepareLocalDevEnv({ envPath, examplePath, nodeEnv: 'development' });
      expect(run1.createdEnv).toBe(true);
      expect(run1.updatedKeys).toEqual([
        'AUTH_DATABASE_URL',
        'AUTH_JWT_SECRET',
        'AUTH_LOCKOUT_HMAC_KEY',
        'AUTH_LOCKOUT_HMAC_KEY_VERSION',
        'OPS_TOKEN',
      ]);

      const env1 = parseEnvFile(await readFile(envPath, 'utf8'));
      const authUrl1 = env1.get('AUTH_DATABASE_URL') ?? '';
      const jwt1 = env1.get('AUTH_JWT_SECRET') ?? '';
      const lockoutKey1 = env1.get('AUTH_LOCKOUT_HMAC_KEY') ?? '';
      const lockoutVersion1 = env1.get('AUTH_LOCKOUT_HMAC_KEY_VERSION') ?? '';
      const ops1 = env1.get('OPS_TOKEN') ?? '';

      expect(isLocalDevDbUrl(authUrl1)).toBe(true);
      expect(new URL(authUrl1).username).toBe('auth_app_user');
      expect(new URL(authUrl1).password).not.toBe('change_me');
      expect(new URL(authUrl1).password.length).toBeGreaterThanOrEqual(32);
      expect(Buffer.byteLength(jwt1, 'utf8')).toBeGreaterThanOrEqual(32);
      expect(Buffer.byteLength(lockoutKey1, 'utf8')).toBeGreaterThanOrEqual(64);
      expect(lockoutKey1).not.toBe(jwt1);
      expect(lockoutVersion1).toBe('1');
      expect(ops1.length).toBeGreaterThanOrEqual(32);

      // Repeated run must be idempotent and never rotate existing secrets
      const run2 = await prepareLocalDevEnv({ envPath, examplePath, nodeEnv: 'development' });
      expect(run2.createdEnv).toBe(false);
      expect(run2.updatedKeys).toEqual([]);
      const env2 = parseEnvFile(await readFile(envPath, 'utf8'));
      expect(env2.get('AUTH_DATABASE_URL')).toBe(authUrl1);
      expect(env2.get('AUTH_JWT_SECRET')).toBe(jwt1);
      expect(env2.get('AUTH_LOCKOUT_HMAC_KEY')).toBe(lockoutKey1);
      expect(env2.get('AUTH_LOCKOUT_HMAC_KEY_VERSION')).toBe('1');
      expect(env2.get('OPS_TOKEN')).toBe(ops1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('syncs auth_app_user password transactionally using set_config and rejects non-dev URLs', async () => {
    const queries: string[] = [];
    const fakeClient = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return { rows: [] };
      }),
      end: vi.fn(async () => undefined),
    };

    const res = await syncLocalAuthRolePassword(
      'postgres://postgres:pg@127.0.0.1:55432/postgres',
      'postgres://auth_app_user:super_random_dev_secret_1234567890@127.0.0.1:55432/postgres',
      { createClient: () => fakeClient },
    );
    expect(res).toEqual({ synced: true });
    expect(queries[0]).toBe('BEGIN');
    expect(queries[1]).toBe('SELECT set_config($1, $2, true)');
    expect(queries[2]).toContain('ALTER ROLE auth_app_user WITH PASSWORD');
    expect(queries[4]).toBe('COMMIT');

    await expect(
      syncLocalAuthRolePassword(
        'postgres://postgres:pg@127.0.0.1:55433/crm_test',
        'postgres://auth_app_user:super_random_dev_secret_1234567890@127.0.0.1:55432/postgres',
      ),
    ).rejects.toThrow(/non-local-dev admin database URL/i);
  });

  it('passes --env-file-if-exists=.env to scripts/dev-bootstrap.mjs in package.json dev script', async () => {
    const pkg = JSON.parse(await readFile(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.dev).toContain('node --env-file-if-exists=.env scripts/dev-bootstrap.mjs');
  });
});

describe('production database URL hardening (DATABASE_URL & AUTH_DATABASE_URL)', () => {
  it('rejects placeholder change_me passwords (plain, mixed case, and percent-encoded) in production without leaking credentials', () => {
    const badUrls = [
      'postgres://app_user:change_me@rds.internal:5432/postgres',
      'postgresql://app_user:CHANGE_ME@rds.internal:5432/postgres',
      'postgres://app_user:change%5Fme@rds.internal:5432/postgres',
      'postgres://app_user:%63hange_me@rds.internal:5432/postgres',
    ];

    for (const url of badUrls) {
      let appErr: Error | undefined;
      try {
        getApplicationDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: url });
      } catch (e) {
        appErr = e as Error;
      }
      expect(appErr).toBeDefined();
      expect(appErr?.message).toMatch(/DATABASE_URL must not use the placeholder password in production/i);
      expect(appErr?.message).not.toContain('app_user');
      expect(appErr?.message).not.toContain('change_me');
      expect(appErr?.message).not.toContain('rds.internal');

      const authUrl = url.replace('app_user', 'auth_app_user');
      let authErr: Error | undefined;
      try {
        getAuthDatabaseUrl({ NODE_ENV: 'production', AUTH_DATABASE_URL: authUrl });
      } catch (e) {
        authErr = e as Error;
      }
      expect(authErr).toBeDefined();
      expect(authErr?.message).toMatch(/AUTH_DATABASE_URL must not use the placeholder password in production/i);
      expect(authErr?.message).not.toContain('auth_app_user');
      expect(authErr?.message).not.toContain('change_me');
      expect(authErr?.message).not.toContain('rds.internal');
    }
  });

  it('rejects invalid percent-encoded passwords and missing required DB URLs in production', () => {
    expect(() => getApplicationDatabaseUrl({ NODE_ENV: 'production' })).toThrow(
      /DATABASE_URL is required in production/i,
    );
    expect(() => getAuthDatabaseUrl({ NODE_ENV: 'production' })).toThrow(
      /AUTH_DATABASE_URL is not configured/i,
    );
    expect(() =>
      getApplicationDatabaseUrl({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://app_user:bad%ZZpass@rds.internal:5432/postgres',
      }),
    ).toThrow(/invalid percent-encoded password/i);
    expect(() =>
      getAuthDatabaseUrl({
        NODE_ENV: 'production',
        AUTH_DATABASE_URL: 'postgres://auth_app_user:bad%ZZpass@rds.internal:5432/postgres',
      }),
    ).toThrow(/invalid percent-encoded password/i);
  });

  it('accepts strong production credentials (including percent-encoded characters) and keeps local dev behavior unchanged', () => {
    const prodAppUrl = 'postgresql://app_user:Str0ng%40Prod%2FSecret99!@rds.internal:5432/postgres';
    const prodAuthUrl = 'postgresql://auth_app_user:Auth%23Str0ng%2520Secret88!@rds.internal:5432/postgres';

    expect(getApplicationDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: prodAppUrl })).toBe(prodAppUrl);
    expect(getAuthDatabaseUrl({ NODE_ENV: 'production', AUTH_DATABASE_URL: prodAuthUrl })).toBe(prodAuthUrl);

    // Local development keeps default fallback and allows local change_me
    expect(getApplicationDatabaseUrl({ NODE_ENV: 'development' })).toBe(
      'postgres://app_user:change_me@127.0.0.1:55432/postgres',
    );
    expect(
      getApplicationDatabaseUrl({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgres://app_user:change_me@127.0.0.1:55432/postgres',
      }),
    ).toBe('postgres://app_user:change_me@127.0.0.1:55432/postgres');
    expect(
      getAuthDatabaseUrl({
        NODE_ENV: 'development',
        AUTH_DATABASE_URL: 'postgres://auth_app_user:change_me@127.0.0.1:55432/postgres',
      }),
    ).toBe('postgres://auth_app_user:change_me@127.0.0.1:55432/postgres');
  });
});

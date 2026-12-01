import { readFileSync } from 'node:fs';
import pg from 'pg';
import { isProductionEnv } from './config.js';

const LOCAL_DEV_DATABASE_URL = 'postgres://app_user:change_me@127.0.0.1:55432/postgres';

function parsePostgresUrl(raw: string, varName: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${varName} must be a valid postgres:// or postgresql:// URL`);
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`${varName} must use the postgres:// or postgresql:// scheme`);
  }

  return parsed;
}

function assertSafeProductionDbPassword(
  parsed: URL,
  varName: string,
  env: Record<string, string | undefined>,
): void {
  if (!isProductionEnv(env)) return;

  let decodedPassword: string;
  try {
    decodedPassword = decodeURIComponent(parsed.password);
  } catch {
    throw new Error(`${varName} contains an invalid percent-encoded password`);
  }

  if (decodedPassword.trim().toLowerCase() === 'change_me') {
    throw new Error(`${varName} must not use the placeholder password in production`);
  }
}

/**
 * Validates and returns DATABASE_URL for the main application connection pool
 * (`app_user`). In production, fails closed when missing, malformed, or using
 * the placeholder `change_me` password. In local development, falls back to the
 * dedicated local dev port (55432). Never logs URLs, usernames, or passwords.
 */
export function getApplicationDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = (env.DATABASE_URL ?? '').trim();
  if (!raw) {
    if (isProductionEnv(env)) {
      throw new Error('DATABASE_URL is required in production');
    }
    return LOCAL_DEV_DATABASE_URL;
  }

  const parsed = parsePostgresUrl(raw, 'DATABASE_URL');
  assertSafeProductionDbPassword(parsed, 'DATABASE_URL', env);
  return raw;
}

/**
 * Validates and returns AUTH_DATABASE_URL for the dedicated `auth_app_user`
 * connection pool. Fails closed if missing, malformed, or using the placeholder
 * `change_me` password in production; never logs URLs or falls back to
 * DATABASE_URL (`app_user`).
 */
export function getAuthDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = (env.AUTH_DATABASE_URL ?? '').trim();
  if (!raw) {
    throw new Error('AUTH_DATABASE_URL is not configured');
  }

  const parsed = parsePostgresUrl(raw, 'AUTH_DATABASE_URL');
  assertSafeProductionDbPassword(parsed, 'AUTH_DATABASE_URL', env);
  return raw;
}

export function createAuthPool(
  env: Record<string, string | undefined> = process.env,
): pg.Pool {
  const caPath = (env.RDS_CA_CERT_PATH ?? '').trim();
  return new pg.Pool({
    connectionString: getAuthDatabaseUrl(env),
    ...(caPath ? { ssl: { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true } } : {}),
  });
}

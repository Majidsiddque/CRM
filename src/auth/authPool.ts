import { readFileSync } from 'node:fs';
import pg from 'pg';

/**
 * Validates and returns AUTH_DATABASE_URL for the dedicated `auth_app_user`
 * connection pool. Fails closed if missing or malformed; never logs URLs
 * or falls back to DATABASE_URL (`app_user`).
 */
export function getAuthDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = (env.AUTH_DATABASE_URL ?? '').trim();
  if (!raw) {
    throw new Error('AUTH_DATABASE_URL is not configured');
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('AUTH_DATABASE_URL must be a valid postgres:// or postgresql:// URL');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('AUTH_DATABASE_URL must use the postgres:// or postgresql:// scheme');
  }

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

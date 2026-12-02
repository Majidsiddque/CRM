// Local development bootstrap for one-command `npm run dev`.
//
// Safely provisions missing/placeholder local development secrets in `.env`
// (AUTH_DATABASE_URL, AUTH_JWT_SECRET, OPS_TOKEN) and synchronizes the local
// `auth_app_user` password in Docker Postgres (`127.0.0.1:55432/postgres`) so
// developers never have to run manual SQL or edit roles after a clean checkout.
//
// Safety invariants:
// - Refuses to run when NODE_ENV=production.
// - Only touches PostgreSQL on 127.0.0.1:55432 or localhost:55432 (`postgres`).
// - Never touches port 55433 (reserved for disposable `crm_test`).
// - Never overwrites existing non-placeholder secrets in `.env`.
// - Never prints passwords, secrets, or connection URLs.

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

export const LOCAL_DEV_DB_PORT = '55432';
export const LOCAL_DEV_ADMIN_URL = `postgres://postgres:pg@127.0.0.1:${LOCAL_DEV_DB_PORT}/postgres`;
export const LOCAL_DEV_APP_URL = `postgres://app_user:change_me@127.0.0.1:${LOCAL_DEV_DB_PORT}/postgres`;

const PLACEHOLDER_VALUES = new Set([
  '',
  'replace_with_distinct_auth_password',
  'replace_with_a_long_random_secret',
  'choose_a_long_random_string',
]);

export function isPlaceholderValue(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_VALUES.has(trimmed)) return true;
  return trimmed.includes('replace_with_');
}

export function isLocalDevDbUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    return false;
  }
  if (parsed.port !== LOCAL_DEV_DB_PORT) {
    return false;
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  return dbName === 'postgres';
}

export function parseEnvFile(content) {
  const map = new Map();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    map.set(key, val);
  }
  return map;
}

export function upsertEnvContent(content, updates) {
  const pending = new Map(Object.entries(updates));
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.length > 0 ? content.split(/\r?\n/) : [];
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return line;
    const key = trimmed.slice(0, eq).trim();
    if (!pending.has(key)) return line;
    const newVal = pending.get(key);
    pending.delete(key);
    return `${key}=${newVal}`;
  });

  for (const [key, val] of pending) {
    nextLines.push(`${key}=${val}`);
  }

  return nextLines.join(eol).replace(/(?:\r?\n)*$/, eol);
}

function generateSecret(byteLength = 32) {
  return randomBytes(byteLength).toString('base64url');
}

export async function prepareLocalDevEnv(options = {}) {
  const nodeEnv = String(options.nodeEnv ?? process.env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'production') {
    throw new Error('scripts/dev-bootstrap.mjs refuses to run when NODE_ENV=production');
  }

  const envPath = options.envPath ?? resolve(REPO_ROOT, '.env');
  const examplePath = options.examplePath ?? resolve(REPO_ROOT, '.env.example');

  let content = '';
  let createdEnv = false;
  if (existsSync(envPath)) {
    content = await readFile(envPath, 'utf8');
  } else if (existsSync(examplePath)) {
    content = await readFile(examplePath, 'utf8');
    createdEnv = true;
  }

  const current = parseEnvFile(content);
  const updates = {};

  const currentDbUrl = current.get('DATABASE_URL') ?? '';
  if (!currentDbUrl) {
    updates.DATABASE_URL = LOCAL_DEV_APP_URL;
  }

  let authDbUrl = current.get('AUTH_DATABASE_URL') ?? '';
  if (isPlaceholderValue(authDbUrl)) {
    const authPw = generateSecret(32);
    authDbUrl = `postgres://auth_app_user:${authPw}@127.0.0.1:${LOCAL_DEV_DB_PORT}/postgres`;
    updates.AUTH_DATABASE_URL = authDbUrl;
  }

  const currentJwt = current.get('AUTH_JWT_SECRET') ?? '';
  if (isPlaceholderValue(currentJwt) || Buffer.byteLength(currentJwt, 'utf8') < 32) {
    updates.AUTH_JWT_SECRET = generateSecret(48);
  }

  const currentLockoutKey = current.get('AUTH_LOCKOUT_HMAC_KEY') ?? '';
  if (isPlaceholderValue(currentLockoutKey) || Buffer.byteLength(currentLockoutKey, 'utf8') < 32) {
    updates.AUTH_LOCKOUT_HMAC_KEY = generateSecret(48);
  }

  const currentLockoutVersion = (current.get('AUTH_LOCKOUT_HMAC_KEY_VERSION') ?? '').trim();
  if (!/^[1-9]\d*$/.test(currentLockoutVersion)) {
    updates.AUTH_LOCKOUT_HMAC_KEY_VERSION = '1';
  }

  const currentOps = current.get('OPS_TOKEN') ?? '';
  if (isPlaceholderValue(currentOps)) {
    updates.OPS_TOKEN = generateSecret(32);
  }

  const updatedKeys = Object.keys(updates);
  if (createdEnv || updatedKeys.length > 0) {
    const nextContent = upsertEnvContent(content, updates);
    await writeFile(envPath, nextContent, 'utf8');
  }

  return {
    createdEnv,
    updatedKeys,
    authDbUrl,
  };
}

export async function syncLocalAuthRolePassword(adminUrl, authDbUrl, options = {}) {
  if (!isLocalDevDbUrl(adminUrl)) {
    throw new Error('Refusing to sync auth_app_user password on non-local-dev admin database URL');
  }
  if (!isLocalDevDbUrl(authDbUrl)) {
    return { synced: false, reason: 'non-local-dev-auth-url' };
  }

  const parsedAuth = new URL(authDbUrl);
  if (parsedAuth.username !== 'auth_app_user') {
    throw new Error('AUTH_DATABASE_URL must use role auth_app_user');
  }
  const authPassword = decodeURIComponent(parsedAuth.password);
  if (!authPassword || authPassword === 'change_me') {
    throw new Error('AUTH_DATABASE_URL must have a distinct non-default password');
  }

  const createClient = options.createClient ?? ((conn) => new pg.Client({ connectionString: conn }));
  const client = createClient(adminUrl);
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT set_config($1, $2, true)', ['app.dev_auth_pw', authPassword]);
    await client.query(`
      DO $$
      BEGIN
        EXECUTE format(
          'ALTER ROLE auth_app_user WITH PASSWORD %L',
          current_setting('app.dev_auth_pw', true)
        );
      END
      $$;
    `);
    await client.query('SELECT set_config($1, $2, true)', ['app.dev_auth_pw', '']);
    await client.query('COMMIT');
    return { synced: true };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
}

async function main() {
  const { createdEnv, updatedKeys, authDbUrl } = await prepareLocalDevEnv();
  const adminUrl = (process.env.MIGRATION_DATABASE_URL ?? LOCAL_DEV_ADMIN_URL).trim();
  const syncResult = await syncLocalAuthRolePassword(adminUrl, authDbUrl);

  const summary = [];
  if (createdEnv) summary.push('created .env from .env.example');
  if (updatedKeys.length > 0) summary.push(`provisioned ${updatedKeys.join(', ')}`);
  if (syncResult.synced) summary.push('synced local auth_app_user credentials');
  console.log(
    summary.length > 0
      ? `dev bootstrap complete (${summary.join('; ')})`
      : 'dev bootstrap verified (local environment up to date)',
  );
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  main().catch((err) => {
    const msg = String(err instanceof Error ? err.message : err).replace(
      /postgres(?:ql)?:\/\/[^\s'"]+/gi,
      '[REDACTED_DB_URL]',
    );
    console.error(`dev bootstrap failed: ${msg}`);
    process.exitCode = 1;
  });
}

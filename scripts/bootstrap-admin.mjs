// Controlled first-administrator bootstrap script.
//
// Creates the initial ADMIN user for an existing institute using Argon2id
// password hashing. Never accepts passwords via CLI arguments, never prints
// secrets or database URLs, and refuses to overwrite an existing ADMIN.
//
// Required environment variables:
//   MIGRATION_DATABASE_URL (recommended after migration 005 since app_user has
//   no direct table privileges on auth tables; DATABASE_URL fallback kept for
//   privileged local setups)
//   BOOTSTRAP_ADMIN_EMAIL
//   BOOTSTRAP_ADMIN_PASSWORD   (min 12 chars, max 128 chars, never 'change_me')
//   BOOTSTRAP_ADMIN_INSTITUTE_ID (UUID of an existing row in public.institutes)
// Optional:
//   BOOTSTRAP_ADMIN_NAME       (defaults to 'Institute Administrator')

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import argon2 from 'argon2';
import pg from 'pg';
import { sanitizeMigrationError } from './run-migrations.mjs';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
};

export function validateBootstrapAdminEnv(env = process.env, argv = process.argv.slice(2)) {
  if (argv.some((arg) => /password|secret/i.test(arg))) {
    throw new Error('Passwords must be supplied via environment variables, never CLI arguments.');
  }

  const dbUrl = (env.MIGRATION_DATABASE_URL ?? env.DATABASE_URL ?? '').trim();
  if (!dbUrl) {
    throw new Error('DATABASE_URL or MIGRATION_DATABASE_URL is required.');
  }

  const email = (env.BOOTSTRAP_ADMIN_EMAIL ?? '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    throw new Error('BOOTSTRAP_ADMIN_EMAIL must be a valid email address.');
  }

  const password = env.BOOTSTRAP_ADMIN_PASSWORD ?? '';
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new Error('BOOTSTRAP_ADMIN_PASSWORD must be between 12 and 128 characters.');
  }
  if (password.trim().toLowerCase() === 'change_me' || /^password/i.test(password.trim())) {
    throw new Error('BOOTSTRAP_ADMIN_PASSWORD cannot be a default or weak password.');
  }

  const instituteId = (env.BOOTSTRAP_ADMIN_INSTITUTE_ID ?? '').trim();
  if (!UUID_RE.test(instituteId)) {
    throw new Error('BOOTSTRAP_ADMIN_INSTITUTE_ID must be a valid UUID.');
  }

  const fullName = (env.BOOTSTRAP_ADMIN_NAME ?? '').trim() || 'Institute Administrator';
  return { dbUrl, email, password, instituteId, fullName };
}

export async function bootstrapFirstAdmin(env = process.env, options = {}) {
  const cfg = validateBootstrapAdminEnv(env, options.argv ?? []);
  const passwordHash = await argon2.hash(cfg.password, ARGON2_OPTIONS);

  const createPool =
    options.createPool ?? ((conn) => new pg.Pool({ connectionString: conn }));
  const pool = createPool(cfg.dbUrl);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const inst = await client.query(
      'SELECT id FROM public.institutes WHERE id = $1',
      [cfg.instituteId],
    );
    if (inst.rowCount !== 1) {
      throw new Error('Target institute does not exist.');
    }

    const existingAdmin = await client.query(
      `SELECT id
         FROM public.institute_memberships
        WHERE institute_id = $1
          AND role = 'ADMIN'
          AND is_active = true
        LIMIT 1`,
      [cfg.instituteId],
    );
    if ((existingAdmin.rowCount ?? 0) > 0) {
      throw new Error('An active ADMIN already exists for this institute; refusing to overwrite.');
    }

    const userRes = await client.query(
      `INSERT INTO public.users (email, full_name, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, email, full_name`,
      [cfg.email, cfg.fullName, passwordHash],
    );
    const user = userRes.rows[0];

    await client.query(
      `INSERT INTO public.institute_memberships (user_id, institute_id, role)
       VALUES ($1, $2, 'ADMIN')`,
      [user.id, cfg.instituteId],
    );

    await client.query('COMMIT');
    return {
      userId: user.id,
      email: user.email,
      instituteId: cfg.instituteId,
      role: 'ADMIN',
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const safeMsg = sanitizeMigrationError(err instanceof Error ? err.message : String(err))
      .split(cfg.password)
      .join('[REDACTED]');
    throw new Error(`Admin bootstrap failed: ${safeMsg}`, { cause: err });
  } finally {
    client.release();
    await pool.end();
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  try {
    const created = await bootstrapFirstAdmin(process.env, { argv: process.argv.slice(2) });
    console.log(
      `Bootstrapped initial ADMIN user (${created.email}) for institute ${created.instituteId}.`,
    );
  } catch (err) {
    console.error(sanitizeMigrationError(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  }
}

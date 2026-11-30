// Safe one-time staging PostgreSQL bootstrap & Amazon RDS ownership preflight.
//
// Numbered migrations (001, 002, 003, ...) cannot initialize an empty database
// because they depend on `pgcrypto`, `public.institutes`, and `app_user` from
// `db/schema.sql`. This script performs the one-time staging bootstrap safely:
//   1. Reads `MIGRATION_DATABASE_URL` and `STAGING_APP_USER_PASSWORD` from env
//      (never from CLI arguments, never hardcoded, rejects 'change_me').
//   2. Applies `db/schema.sql` with database-name handling aligned to the
//      actual target database (not hardcoded `postgres`).
//   3. Immediately rotates `app_user` password using a parameterized
//      transaction-local setting (never interpolated into logged SQL).
//   4. Prepares `whatsapp_lookup_executor` and grants membership ONLY to the
//      migration principal (`CURRENT_USER`, NEVER `app_user`) so Amazon RDS
//      `rds_superuser` can execute `ALTER FUNCTION ... OWNER TO whatsapp_lookup_executor`
//      in migration `002_whatsapp_messaging_tables.sql`.
//   5. Never runs `db/seed.sql`.

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { sanitizeMigrationError } from './run-migrations.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const SCHEMA_PATH = resolve(__dirname, '..', 'db', 'schema.sql');
const MIN_PASSWORD_LENGTH = 16;

export function validateBootstrapConfig(env = process.env) {
  const migrationUrl = (env.MIGRATION_DATABASE_URL ?? '').trim();
  if (!migrationUrl) {
    throw new Error('MIGRATION_DATABASE_URL is required for staging bootstrap.');
  }

  let parsedUrl;
  try {
    parsedUrl = new globalThis.URL(migrationUrl);
  } catch {
    throw new Error('MIGRATION_DATABASE_URL must be a valid postgres:// or postgresql:// URL.');
  }

  if (parsedUrl.protocol !== 'postgres:' && parsedUrl.protocol !== 'postgresql:') {
    throw new Error('MIGRATION_DATABASE_URL must use the postgres:// or postgresql:// scheme.');
  }

  const databaseName = decodeURIComponent(parsedUrl.pathname.replace(/^\//, ''));
  if (!databaseName || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(databaseName)) {
    throw new Error('MIGRATION_DATABASE_URL must include a valid target database name.');
  }

  const appUserPassword = (env.STAGING_APP_USER_PASSWORD ?? '').trim();
  if (!appUserPassword) {
    throw new Error('STAGING_APP_USER_PASSWORD is required (set via environment, never CLI args).');
  }
  if (appUserPassword.toLowerCase() === 'change_me') {
    throw new Error('STAGING_APP_USER_PASSWORD must not be the default development password.');
  }
  if (appUserPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `STAGING_APP_USER_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
    );
  }

  const authAppUserPassword = (env.STAGING_AUTH_APP_USER_PASSWORD ?? '').trim();
  if (!authAppUserPassword) {
    throw new Error(
      'STAGING_AUTH_APP_USER_PASSWORD is required (set via environment, never CLI args).',
    );
  }
  if (authAppUserPassword.toLowerCase() === 'change_me') {
    throw new Error('STAGING_AUTH_APP_USER_PASSWORD must not be the default development password.');
  }
  if (authAppUserPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `STAGING_AUTH_APP_USER_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
    );
  }
  if (authAppUserPassword === appUserPassword) {
    throw new Error(
      'STAGING_AUTH_APP_USER_PASSWORD must be distinct from STAGING_APP_USER_PASSWORD.',
    );
  }

  return { migrationUrl, databaseName, appUserPassword, authAppUserPassword };
}

/**
 * Verifies Amazon RDS PostgreSQL role preconditions required for migrations 002
 * (`whatsapp_lookup_executor`) and 005 (`auth_executor`) while confirming
 * `app_user` has zero membership or elevated privileges.
 */
export async function verifyRdsOwnershipPreconditions(client) {
  const res = await client.query(`
    SELECT
      current_user AS migration_role,
      pg_has_role(current_user, 'whatsapp_lookup_executor', 'MEMBER') AS migration_role_is_member,
      pg_has_role('app_user', 'whatsapp_lookup_executor', 'MEMBER') AS app_user_is_member,
      (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = 'whatsapp_lookup_executor') AS lookup_is_super,
      (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = 'whatsapp_lookup_executor') AS lookup_bypassrls,
      (SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = 'whatsapp_lookup_executor') AS lookup_can_login,
      pg_has_role(current_user, 'auth_executor', 'MEMBER') AS migration_role_is_auth_member,
      pg_has_role('app_user', 'auth_executor', 'MEMBER') AS app_user_is_auth_member,
      (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = 'auth_executor') AS auth_is_super,
      (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = 'auth_executor') AS auth_bypassrls,
      (SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = 'auth_executor') AS auth_can_login,
      pg_has_role('auth_app_user', 'auth_executor', 'MEMBER') AS auth_app_is_executor_member,
      pg_has_role('auth_app_user', 'app_user', 'MEMBER') AS auth_app_is_app_user_member,
      pg_has_role('app_user', 'auth_app_user', 'MEMBER') AS app_user_is_auth_app_member,
      (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = 'auth_app_user') AS auth_app_is_super,
      (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = 'auth_app_user') AS auth_app_bypassrls
  `);

  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to inspect PostgreSQL role preconditions.');
  }
  if (!row.migration_role_is_member) {
    throw new Error(
      `Migration role "${row.migration_role}" is not a member of whatsapp_lookup_executor; ALTER FUNCTION OWNER will fail on Amazon RDS.`,
    );
  }
  if (row.app_user_is_member) {
    throw new Error('Security violation: app_user must NEVER be a member of whatsapp_lookup_executor.');
  }
  if (row.lookup_is_super || row.lookup_bypassrls || row.lookup_can_login) {
    throw new Error('Security violation: whatsapp_lookup_executor has unexpected elevated privileges.');
  }
  if (row.migration_role_is_auth_member === false) {
    throw new Error(
      `Migration role "${row.migration_role}" is not a member of auth_executor; ALTER FUNCTION OWNER will fail on Amazon RDS.`,
    );
  }
  if (row.app_user_is_auth_member) {
    throw new Error('Security violation: app_user must NEVER be a member of auth_executor.');
  }
  if (row.auth_is_super || row.auth_bypassrls || row.auth_can_login) {
    throw new Error('Security violation: auth_executor has unexpected elevated privileges.');
  }
  if (row.auth_app_is_executor_member || row.auth_app_is_app_user_member || row.app_user_is_auth_app_member) {
    throw new Error('Security violation: auth_app_user must be strictly isolated from app_user and auth_executor.');
  }
  if (row.auth_app_is_super || row.auth_app_bypassrls) {
    throw new Error('Security violation: auth_app_user has unexpected elevated privileges.');
  }
  return row;
}

export async function bootstrapStagingDatabase(env = process.env, options = {}) {
  const config = validateBootstrapConfig(env);
  const schemaPath = options.schemaPath ?? SCHEMA_PATH;
  const rawSchemaSql = await readFile(schemaPath, 'utf8');

  // Strip hardcoded local-dev password and database name from schema.sql before
  // execution so 'change_me' is never sent to staging PostgreSQL, and we apply
  // the real password + current_database() GRANT CONNECT in the same transaction.
  const schemaSql = rawSchemaSql
    .replace(/PASSWORD\s+'change_me'/i, '/* password set transactionally below */')
    .replace(
      /GRANT\s+CONNECT\s+ON\s+DATABASE\s+postgres\s+TO\s+app_user\s*;/i,
      '-- Replaced by explicit current_database() GRANT CONNECT in staging bootstrap.',
    );

  const createPool =
    options.createPool ?? ((conn) => new pg.Pool({ connectionString: conn }));
  const pool = createPool(config.migrationUrl);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(schemaSql);

    // Rotate app_user password without embedding the secret in SQL text.
    await client.query("SELECT set_config('app.bootstrap_app_user_pw', $1, true)", [
      config.appUserPassword,
    ]);
    await client.query(`
      DO $$
      BEGIN
        EXECUTE format(
          'ALTER ROLE app_user WITH PASSWORD %L',
          current_setting('app.bootstrap_app_user_pw', true)
        );
        EXECUTE format(
          'GRANT CONNECT ON DATABASE %I TO app_user',
          current_database()
        );
      END
      $$;
    `);
    await client.query("SELECT set_config('app.bootstrap_app_user_pw', '', true)");

    // Amazon RDS PostgreSQL ownership preflight for migrations 002 and 005:
    // Create the restricted executor roles and grant membership ONLY to the
    // migration principal (never to app_user) so rds_superuser can transfer
    // ownership of SECURITY DEFINER functions cleanly.
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'whatsapp_lookup_executor'
        ) THEN
          CREATE ROLE whatsapp_lookup_executor
            NOLOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOBYPASSRLS;
        END IF;
        EXECUTE format('GRANT whatsapp_lookup_executor TO %I', current_user);

        IF NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'auth_executor'
        ) THEN
          CREATE ROLE auth_executor
            NOLOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOBYPASSRLS;
        END IF;
        EXECUTE format('GRANT auth_executor TO %I', current_user);

        IF NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'auth_app_user'
        ) THEN
          CREATE ROLE auth_app_user
            LOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOBYPASSRLS;
        END IF;
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO auth_app_user', current_database());
        GRANT USAGE ON SCHEMA public TO auth_app_user;
      END
      $$;
    `);

    // Set auth_app_user password transactionally without embedding the secret in SQL text.
    await client.query("SELECT set_config('app.bootstrap_auth_app_user_pw', $1, true)", [
      config.authAppUserPassword,
    ]);
    await client.query(`
      DO $$
      BEGIN
        EXECUTE format(
          'ALTER ROLE auth_app_user WITH PASSWORD %L',
          current_setting('app.bootstrap_auth_app_user_pw', true)
        );
      END
      $$;
    `);
    await client.query("SELECT set_config('app.bootstrap_auth_app_user_pw', '', true)");

    const preconditions = await verifyRdsOwnershipPreconditions(client);
    await client.query('COMMIT');
    return { databaseName: config.databaseName, preconditions };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const safeMsg = sanitizeMigrationError(err instanceof Error ? err.message : String(err))
      .split(config.appUserPassword)
      .join('[REDACTED_PASSWORD]')
      .split(config.authAppUserPassword)
      .join('[REDACTED_PASSWORD]');
    throw new Error(`Staging bootstrap failed: ${safeMsg}`, { cause: err });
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
    const result = await bootstrapStagingDatabase();
    console.log(
      `Staging bootstrap complete for database "${result.databaseName}" (RDS ownership preflight verified; seed.sql was NOT run).`,
    );
  } catch (err) {
    console.error(sanitizeMigrationError(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  }
}

import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import pg from 'pg';

const MIGRATION_ADVISORY_LOCK_KEY = 804212;
const NUMBERED_MIGRATION_RE = /^(\d+)_.+\.sql$/;

interface RdsMasterSecret {
  username: string;
  password: string;
  host?: string;
  port?: number;
  dbname?: string;
}

function required(name: string): string {
  const value = (process.env[name] ?? '').trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function sanitizeErrorMessage(message: string): string {
  return String(message).replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DB_URL]');
}

export function sortMigrationFiles(files: string[]): string[] {
  return files
    .filter((name) => NUMBERED_MIGRATION_RE.test(name))
    .sort((a, b) => {
      const numA = Number(NUMBERED_MIGRATION_RE.exec(a)?.[1] ?? 0);
      const numB = Number(NUMBERED_MIGRATION_RE.exec(b)?.[1] ?? 0);
      return numA - numB || a.localeCompare(b);
    });
}

async function secretHasCurrentVersion(
  secrets: SecretsManagerClient,
  secretArn: string,
): Promise<boolean> {
  const desc = await secrets.send(new DescribeSecretCommand({ SecretId: secretArn }));
  return Object.values(desc.VersionIdsToStages ?? {}).some((stages) =>
    stages.includes('AWSCURRENT'),
  );
}

async function setRolePasswordTransactionally(
  connection: pg.Client,
  roleName: 'app_user' | 'auth_app_user',
  password: string,
): Promise<void> {
  const settingKey =
    roleName === 'app_user'
      ? 'app.migrate_app_user_pw'
      : 'app.migrate_auth_app_user_pw';
  await connection.query('BEGIN');
  try {
    await connection.query('SELECT set_config($1, $2, true)', [settingKey, password]);
    await connection.query(`
      DO $$
      BEGIN
        EXECUTE format(
          'ALTER ROLE ${roleName} WITH PASSWORD %L',
          current_setting('${settingKey}', true)
        );
      END
      $$;
    `);
    await connection.query('SELECT set_config($1, $2, true)', [settingKey, '']);
    await connection.query('COMMIT');
  } catch (err) {
    await connection.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

export interface UnifiedMigrationOptions {
  schemaPath?: string;
  migrationsDir?: string;
  ensureRuntimeCredentials?: (connection: pg.Client) => Promise<void>;
}

/**
 * Executes the complete, idempotent CRM database migration workflow on an open
 * migration-principal PostgreSQL connection:
 *   1. Acquires session advisory lock 804212.
 *   2. Applies baseline `db/schema.sql` (without hardcoded local `change_me`).
 *   3. Prepares restricted executor roles (`whatsapp_lookup_executor`, `auth_executor`)
 *      and `auth_app_user` (never granting executor roles to runtime users).
 *   4. Optionally initializes distinct Secrets Manager credentials once (never rotating).
 *   5. Applies numbered migrations `001`..`008`+ in ascending order, each in its own
 *      transaction, tracked in `public.schema_migrations`.
 *   6. Verifies role isolation invariants before releasing the advisory lock.
 */
export async function runUnifiedDatabaseMigrations(
  connection: pg.Client,
  options: UnifiedMigrationOptions = {},
): Promise<{ total: number; applied: string[] }> {
  const schemaPath = options.schemaPath ?? '/app/db/schema.sql';
  const migrationsDir = options.migrationsDir ?? '/app/db/migrations';

  await connection.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
  try {
    // 1. Apply baseline schema without hardcoded dev password or hardcoded 'postgres' DB name.
    const rawSchema = await readFile(schemaPath, 'utf8');
    const safeSchema = rawSchema
      .replace(/PASSWORD\s+'change_me'/i, '/* password managed separately */')
      .replace(
        /GRANT\s+CONNECT\s+ON\s+DATABASE\s+postgres\s+TO\s+app_user\s*;/i,
        '-- Replaced by explicit current_database() GRANT CONNECT below.',
      );

    await connection.query('BEGIN');
    try {
      await connection.query(safeSchema);
      await connection.query(`
        DO $$
        BEGIN
          EXECUTE format('GRANT CONNECT ON DATABASE %I TO app_user', current_database());

          IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'whatsapp_lookup_executor') THEN
            CREATE ROLE whatsapp_lookup_executor
              NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
          END IF;
          EXECUTE format('GRANT whatsapp_lookup_executor TO %I', current_user);

          IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'auth_executor') THEN
            CREATE ROLE auth_executor
              NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
          END IF;
          EXECUTE format('GRANT auth_executor TO %I', current_user);

          IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'auth_app_user') THEN
            CREATE ROLE auth_app_user
              LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
          END IF;
          EXECUTE format('GRANT CONNECT ON DATABASE %I TO auth_app_user', current_database());
          GRANT USAGE ON SCHEMA public TO auth_app_user;
        END
        $$;
      `);
      await connection.query('COMMIT');
    } catch (err) {
      await connection.query('ROLLBACK').catch(() => undefined);
      throw err;
    }

    // 2. Initialize distinct runtime credentials once if callback provided (staging ECS).
    if (options.ensureRuntimeCredentials) {
      await options.ensureRuntimeCredentials(connection);
    }

    // 3. Apply numbered migrations 001..008+ in ascending numeric order.
    await connection.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const existingRes = await connection.query<{ version: string }>(
      'SELECT version FROM public.schema_migrations ORDER BY version',
    );
    const alreadyApplied = new Set(existingRes.rows.map((r) => r.version));

    const entries = await readdir(migrationsDir);
    const migrationFiles = sortMigrationFiles(entries);
    const applied: string[] = [];

    for (const file of migrationFiles) {
      if (alreadyApplied.has(file)) continue;
      const sql = await readFile(resolve(migrationsDir, file), 'utf8');
      await connection.query('BEGIN');
      try {
        await connection.query(sql);
        await connection.query(
          'INSERT INTO public.schema_migrations (version) VALUES ($1)',
          [file],
        );
        await connection.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await connection.query('ROLLBACK').catch(() => undefined);
        throw new Error(
          `Migration ${file} failed: ${sanitizeErrorMessage(err instanceof Error ? err.message : String(err))}`,
          { cause: err },
        );
      }
    }

    // 4. Verify strict runtime role isolation invariants.
    const check = await connection.query<{
      app_in_auth_exec: boolean;
      app_in_wa_exec: boolean;
      auth_app_in_auth_exec: boolean;
      auth_app_in_app: boolean;
      app_in_auth_app: boolean;
    }>(`
      SELECT
        pg_has_role('app_user', 'auth_executor', 'MEMBER') AS app_in_auth_exec,
        pg_has_role('app_user', 'whatsapp_lookup_executor', 'MEMBER') AS app_in_wa_exec,
        pg_has_role('auth_app_user', 'auth_executor', 'MEMBER') AS auth_app_in_auth_exec,
        pg_has_role('auth_app_user', 'app_user', 'MEMBER') AS auth_app_in_app,
        pg_has_role('app_user', 'auth_app_user', 'MEMBER') AS app_in_auth_app
    `);
    const inv = check.rows[0];
    if (
      !inv ||
      inv.app_in_auth_exec ||
      inv.app_in_wa_exec ||
      inv.auth_app_in_auth_exec ||
      inv.auth_app_in_app ||
      inv.app_in_auth_app
    ) {
      throw new Error('Database role isolation invariant violated after migrations.');
    }

    return { total: migrationFiles.length, applied };
  } finally {
    await connection
      .query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY])
      .catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const region = required('AWS_REGION');
  const masterSecretArn = required('RDS_MASTER_SECRET_ARN');
  const appUrlSecretArn = required('DATABASE_URL_SECRET_ARN');
  const authUrlSecretArn = required('AUTH_DATABASE_URL_SECRET_ARN');
  const dbHost = required('DB_HOST');
  const caPath = process.env.RDS_CA_CERT_PATH ?? '/app/rds-global-bundle.pem';

  const secrets = new SecretsManagerClient({ region });
  const masterResult = await secrets.send(
    new GetSecretValueCommand({ SecretId: masterSecretArn }),
  );
  if (!masterResult.SecretString) {
    throw new Error('RDS master secret has no string value');
  }
  const master = JSON.parse(masterResult.SecretString) as RdsMasterSecret;
  const dbPort = master.port ?? 5432;
  const dbName = master.dbname ?? 'postgres';

  const connection = new pg.Client({
    host: dbHost,
    port: dbPort,
    database: dbName,
    user: master.username,
    password: master.password,
    ssl: { ca: await readFile(caPath, 'utf8'), rejectUnauthorized: true },
  });

  await connection.connect();
  try {
    const result = await runUnifiedDatabaseMigrations(connection, {
      schemaPath: '/app/db/schema.sql',
      migrationsDir: '/app/db/migrations',
      ensureRuntimeCredentials: async (conn) => {
        if (!(await secretHasCurrentVersion(secrets, appUrlSecretArn))) {
          const password = randomBytes(48).toString('base64url');
          await setRolePasswordTransactionally(conn, 'app_user', password);
          const appUrl = new URL(`postgresql://${dbHost}:${dbPort}/${dbName}`);
          appUrl.username = 'app_user';
          appUrl.password = password;
          await secrets.send(
            new PutSecretValueCommand({
              SecretId: appUrlSecretArn,
              SecretString: appUrl.toString(),
            }),
          );
        }

        if (!(await secretHasCurrentVersion(secrets, authUrlSecretArn))) {
          const authPassword = randomBytes(48).toString('base64url');
          await setRolePasswordTransactionally(conn, 'auth_app_user', authPassword);
          const authUrl = new URL(`postgresql://${dbHost}:${dbPort}/${dbName}`);
          authUrl.username = 'auth_app_user';
          authUrl.password = authPassword;
          await secrets.send(
            new PutSecretValueCommand({
              SecretId: authUrlSecretArn,
              SecretString: authUrl.toString(),
            }),
          );
        }
      },
    });

    if (result.applied.length === 0) {
      console.log(`Staging schema and migrations up to date (${result.total} total).`);
    } else {
      console.log(
        `Staging schema verified; applied ${result.applied.length} migration(s): ${result.applied.join(', ')} (${result.total} total).`,
      );
    }
  } finally {
    await connection.end();
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const msg = error instanceof Error ? error.message : 'unknown error';
    console.error('Staging database migration failed:', sanitizeErrorMessage(msg));
    process.exitCode = 1;
  });
}

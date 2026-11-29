// Numbered PostgreSQL migration runner for CRM.
//
// Applies all pending `NNN_*.sql` files in `db/migrations/` inside individual
// transactions, recording applied versions in `public.schema_migrations`.
//
// Works on both fresh databases and existing databases that already loaded
// `db/schema.sql`, without deleting Docker volumes.
//
// Usage:
//   MIGRATION_DATABASE_URL=postgres://postgres:...@host:port/db node scripts/run-migrations.mjs
//   node scripts/run-migrations.mjs --dev-default   (used by `npm run dev` for local Docker DB)

import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = resolve(__dirname, '..', 'db', 'migrations');
const NUMBERED_MIGRATION_RE = /^\d+_[a-z0-9_]+\.sql$/i;
const LOCAL_DEV_ADMIN_URL = 'postgres://postgres:pg@127.0.0.1:55432/postgres';

export async function listMigrationFiles(dir = MIGRATIONS_DIR) {
  const entries = await readdir(dir);
  return entries.filter((name) => NUMBERED_MIGRATION_RE.test(name)).sort();
}

export async function runMigrations(connectionString, dir = MIGRATIONS_DIR) {
  if (!connectionString || connectionString.trim() === '') {
    throw new Error(
      'MIGRATION_DATABASE_URL is required (must connect as a database owner/superuser capable of running DDL).',
    );
  }

  const files = await listMigrationFiles(dir);
  const pool = new pg.Pool({ connectionString: connectionString.trim() });

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const appliedResult = await pool.query('SELECT version FROM public.schema_migrations');
    const applied = new Set(appliedResult.rows.map((row) => String(row.version)));

    const newlyApplied = [];
    for (const file of files) {
      if (applied.has(file)) continue;

      const sql = await readFile(join(dir, file), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        newlyApplied.push(file);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(
          `Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      } finally {
        client.release();
      }
    }

    return { total: files.length, applied: newlyApplied };
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  const useDevDefault = process.argv.includes('--dev-default');
  const connectionString =
    process.env.MIGRATION_DATABASE_URL ?? (useDevDefault ? LOCAL_DEV_ADMIN_URL : '');

  try {
    const result = await runMigrations(connectionString);
    if (result.applied.length === 0) {
      console.log(`migrations up to date (${result.total} total)`);
    } else {
      console.log(`applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

// Creates (or finds) an institute by name and prints its id.
// Reads MIGRATION_DATABASE_URL and INSTITUTE_NAME from the environment.
// Used by create-admin-neon.ps1; prints no secrets.
import pg from 'pg';

const url = (process.env.MIGRATION_DATABASE_URL ?? '').trim();
const name = (process.env.INSTITUTE_NAME ?? '').trim();
if (!url) throw new Error('MIGRATION_DATABASE_URL is required');
if (!name) throw new Error('INSTITUTE_NAME is required');

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const { rows } = await client.query(
    `INSERT INTO institutes (name) VALUES ($1)
     ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    [name],
  );
  console.log(rows[0].id);
} finally {
  await client.end();
}

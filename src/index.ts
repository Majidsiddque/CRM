import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createApp } from './app.js';
import { startJobWorker } from './jobs.js';
import { registerApplicationJobs } from './application-jobs.js';

const caPath = process.env.RDS_CA_CERT_PATH;
const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ?? 'postgres://app_user:change_me@127.0.0.1:55433/postgres',
  ...(caPath ? { ssl: { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true } } : {}),
});

const port = Number(process.env.PORT) || 3000;
const server = createApp(pool).listen(port, () => {
  console.log(`listening on ${port}`);
});
registerApplicationJobs(pool);
const stopWorker = startJobWorker(pool);

// Clean shutdown so ECS/Docker stops are quick and DB connections are released.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    stopWorker();
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  });
}

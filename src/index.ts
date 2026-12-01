import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createApp } from './app.js';
import { createAuthPool } from './auth/authPool.js';
import { startJobWorker } from './jobs.js';
import { registerApplicationJobs } from './application-jobs.js';

const caPath = process.env.RDS_CA_CERT_PATH;
const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ?? 'postgres://app_user:change_me@127.0.0.1:55433/postgres',
  ...(caPath ? { ssl: { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true } } : {}),
});
// Dedicated authentication database pool (`auth_app_user`). Fails closed on
// startup if AUTH_DATABASE_URL is not configured.
const authPool = createAuthPool(process.env);

const port = Number(process.env.PORT) || 3000;
const server = createApp(pool, { authPool }).listen(port, () => {
  console.log(`listening on ${port}`);
});
registerApplicationJobs(pool);
// JOB_WORKER=off disables the background queue worker (used by API tests so they
// cannot consume jobs from a shared queue). Any other value, or unset, keeps it on.
const workerOff = (process.env.JOB_WORKER ?? '').trim().toLowerCase() === 'off';
if (workerOff) console.log('job worker disabled (JOB_WORKER=off)');
const stopWorker = workerOff ? () => undefined : startJobWorker(pool);

// Clean shutdown so ECS/Docker stops are quick and both DB pools are released.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    stopWorker();
    server.close(() => {
      void Promise.allSettled([pool.end(), authPool.end()]).finally(() => process.exit(0));
    });
  });
}

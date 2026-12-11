import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createApp } from './app.js';
import { createAuthPool, getApplicationDatabaseUrl } from './auth/authPool.js';
import { startAuthLockoutCleanup } from './auth/lockoutCleanup.js';
import { getLockoutHmacConfig } from './auth/lockoutConfig.js';
import { startJobWorker } from './jobs.js';
import { registerApplicationJobs } from './application-jobs.js';
import { installProcessErrorTracking } from './observability.js';

installProcessErrorTracking();

const caPath = process.env.RDS_CA_CERT_PATH;
const pool = new pg.Pool({
  connectionString: getApplicationDatabaseUrl(process.env),
  ...(caPath ? { ssl: { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true } } : {}),
});
// Dedicated authentication database pool (`auth_app_user`). Fails closed on
// startup if AUTH_DATABASE_URL is not configured.
const authPool = createAuthPool(process.env);
// Validate progressive login lockout HMAC configuration at startup (fail closed
// in production if missing, short, placeholder, or invalid rotation config).
const lockoutConfig = getLockoutHmacConfig(process.env);

const port = Number(process.env.PORT) || 3000;
const server = createApp(pool, { authPool, auth: { lockoutConfig } }).listen(port, () => {
  console.log(`listening on ${port}`);
});
registerApplicationJobs(pool);
// JOB_WORKER=off disables the background queue worker and periodic lockout cleanup
// (used by API tests so they cannot consume shared jobs). Any other value, or unset, keeps them on.
const workerOff = (process.env.JOB_WORKER ?? '').trim().toLowerCase() === 'off';
if (workerOff) console.log('job worker disabled (JOB_WORKER=off)');
const stopWorker = workerOff ? () => undefined : startJobWorker(pool);
const lockoutCleanup = workerOff ? null : startAuthLockoutCleanup(authPool);

// Clean, idempotent shutdown so ECS/Docker stops are quick, in-flight cleanup
// settles safely, and both DB pools are closed at most once.
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopWorker();
    const stopCleanupPromise = lockoutCleanup ? lockoutCleanup.stop() : Promise.resolve();
    server.close(() => {
      void stopCleanupPromise
        .catch(() => undefined)
        .finally(() => {
          void Promise.allSettled([pool.end(), authPool.end()]).finally(() => process.exit(0));
        });
    });
  });
}

# Local verification — 2026-11-30

Working directory: CRM-main, local branch `main`.

| Command | Result |
|---|---|
| `npm ci` | PASS — added 257 packages; 0 vulnerabilities |
| `npm run typecheck` | PASS — `tsc --noEmit` |
| `npm run lint` | PASS — `eslint .` |
| `npm test` | BLOCKED by local database — 22 passed, 46 failed; failures report `connect ECONNREFUSED 127.0.0.1:55433` |
| `npm run test:isolation` | BLOCKED by local database — 1 passed, 89 failed; failures report `connect ECONNREFUSED 127.0.0.1:55433` |
| `npm run build` | PASS — `tsc` |

Attempted `docker compose up -d --wait`; Docker returned permission denied for `npipe:////./pipe/dockerDesktopLinuxEngine`. No local `postgres` or `psql` executable was found. The database-backed suites were not redirected to staging. Start Docker Desktop and make its Linux engine available, then rerun the two blocked test commands without changing/skipping tests.

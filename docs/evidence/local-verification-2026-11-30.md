# Local verification — 2026-11-30

Working directory: CRM-main, local branch `main`.

| Command | Result |
|---|---|
| `npm ci` | PASS — added 257 packages; 0 vulnerabilities |
| `npm run typecheck` | PASS — `tsc --noEmit` |
| `npm run lint` | PASS — `eslint .` |
| `npm test` | BLOCKED by local database — 22 passed, 46 failed; failures report `connect ECONNREFUSED <PLACEHOLDER>:55433` |
| `npm run test:isolation` | BLOCKED by local database — 1 passed, 89 failed; failures report `connect ECONNREFUSED <PLACEHOLDER>:55433` |
| `npm run build` | PASS — `tsc` |

Attempted `docker compose up -d --wait`; Docker returned permission denied for `npipe:////./pipe/dockerDesktopLinuxEngine`. No local `postgres` or `psql` executable was found. The database-backed suites were not redirected to staging. Start Docker Desktop and make its Linux engine available, then rerun the two blocked test commands without changing/skipping tests.

## Follow-up attempt requested — 2026-11-30

Raw Docker status from this follow-up:

```text
=== Docker engine ===
ServerVersion=
permission denied while trying to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine
DOCKER_INFO_EXIT=1
=== Docker Desktop process ===
(no matching process)
```

I resolved the Docker Desktop Start Menu shortcut and attempted to launch it; no Docker process appeared and `docker info` still returned the error above. `wsl --status` returned `Wsl/E_ACCESSDENIED`. Therefore Docker Desktop is not confirmed running, and `docker compose up -d --wait`, `npm test`, and `npm run test:isolation` were not rerun because the requested precondition was not met. The prior attempted counts recorded above remain 22 passed / 46 failed for `npm test`, and 1 passed / 89 failed for isolation, all database-connection failures. No test was skipped or weakened.

# Testing

## Why a dedicated test database is mandatory

The tests insert, update and (through the app) commit data, and some of those rows can never be
deleted by the application role (`raw_punches`, `punches`, `payments`, `webhook_events`). The
storage test also temporarily rewrites the shared `storage_usage` counter. Running them against
the development database would corrupt it.

So the tests **never read `DATABASE_URL`** and have **no default database**. They require an
explicit `TEST_DATABASE_URL`, validated by `tests/helpers/testDatabase.ts`
(`getTestDatabaseUrl()`) and again by `tests/global-setup.ts` before any test file loads.
The URL must:

- use `postgres://` or `postgresql://`,
- include an explicit port and match the exact allowlist: `127.0.0.1:55433` (or `[::1]:55433`) for
  the local disposable container, or `localhost:5432` for the GitHub Actions service,
- name the database `crm_test` exactly,
- have no query string or fragment (so `?host=` cannot redirect the connection),
- never use port `55432` (the development database port) or any remote host.

Error messages never print the connection string or password.

## 1. Start the disposable test database (PowerShell)

Uses its own container and port (`55433`), with data in memory only. It does not touch the
development database or any Docker volume.

```powershell
docker run -d --name crm-test-db `
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=pg -e POSTGRES_DB=crm_test `
  -p 55433:5432 --tmpfs /var/lib/postgresql/data postgres:16

# wait until this prints "accepting connections"
docker exec crm-test-db pg_isready -U postgres -d crm_test
```

## 2. Initialise schema, migrations, and seed data

Run as the `postgres` superuser (the schema creates the `app_user` role and an extension; numbered migrations in `db/migrations/` add tenant-scoped tables and security helpers):

```powershell
Get-Content db\schema.sql -Raw | docker exec -i crm-test-db psql -U postgres -d crm_test -v ON_ERROR_STOP=1
$env:MIGRATION_DATABASE_URL = 'postgres://postgres:pg@127.0.0.1:55433/crm_test'
node scripts/run-migrations.mjs
Remove-Item Env:MIGRATION_DATABASE_URL
Get-Content db\seed.sql   -Raw | docker exec -i crm-test-db psql -U postgres -d crm_test -v ON_ERROR_STOP=1
```

`seed.sql` is meant to run once on an empty database. To start over, remove the container
(step 4) and repeat steps 1-2.

## 3. Configure `TEST_DATABASE_URL` and run tests

Vitest does not read `.env`, so set the variable in the shell. The `app_user` password is the one
defined in `db/schema.sql`.

```powershell
$env:TEST_DATABASE_URL = 'postgres://app_user:<app_user_password>@127.0.0.1:55433/crm_test'

npm test                 # api, razorpay, punches, attendance, storage, jobs
npm run test:isolation   # row-level-security suites (isolation + experiment-isolation)
npm run test:all         # every file in tests/, including crm.test.ts and guard unit tests (what CI runs)
```

Test files run one at a time (`fileParallelism: false` in `vitest.config.ts`) because they share
tables, the storage quota row and the job queue.

`tests/api.test.ts` starts a child server. The child is given `NODE_ENV=test`,
`DATABASE_URL=<validated TEST_DATABASE_URL>` and `JOB_WORKER=off`, so it can neither inherit a
development database nor consume queued jobs. `JOB_WORKER=off` is the only thing that disables the
worker; when it is unset (development, production) the worker starts as usual.

## 4. Stop and remove the disposable database

```powershell
docker stop crm-test-db
docker rm crm-test-db
```

Because the data directory is `tmpfs`, everything is gone once the container stops.

## CI

`.github/workflows/ci.yml` uses its own ephemeral Postgres service, creates a database named
`crm_test`, applies `db/schema.sql` and `db/seed.sql` to it, and exports
`TEST_DATABASE_URL=postgres://app_user:***@localhost:5432/crm_test`. No external database is used.

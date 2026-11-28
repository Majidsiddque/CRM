# Staging background-jobs experiment — blocked (29 November 2026)

Preflight verification timestamp: 2026-11-28 20:00:08 UTC / 2026-11-29 01:30:08 IST.

The deployed process source starts `startJobWorker(pool)` in `src/index.ts`, and local tests cover growing retry waits, the `failed_jobs` row, ops-token protection, and replay routes. These are code and local-test results only; no staging job was enqueued and no staging SQL query or ops-route request was made.

The AWS preflight command `aws rds describe-db-instances --region ap-southeast-2 --query 'DBInstances[].DBInstanceIdentifier' --output json` returned `[]`, so no staging database or `failed_jobs` table exists to inspect. Once the approved database is deployed, the CI migration task applies `db/schema.sql`; then enqueue a failing job with the ops token, capture retry timestamps and DB rows, list it, and replay it.

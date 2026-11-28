# Attendance machine stand-in

No physical attendance device details were supplied. The experiment uses the repository's software simulator, `scripts/fake-machine.mjs`; this is the fully software-based stand-in.

## Staging receiver

The staging origin is `http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com`. The attendance endpoint is `http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com/iclock/cdata` on port 80. It is HTTP-only and must be used for synthetic staging data only. Do not send real attendance or employee data over this endpoint.

The simulator uploads will return HTTP 500 until the reviewed Terraform plan is applied, CI runs the schema migration, and the deployed database is ready. Confirm `GET /ready` answers `{"status":"running","database":"available"}` before running the experiments.

## Normal, duplicate, clock, and backlog runs

From the repository root:

```powershell
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-STAGING-DEDUP --twice
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-STAGING-CLOCK --clock-offset-minutes=120
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-STAGING-BACKLOG --backlog=3
```

Compare the submitted tab-separated body with `raw_punches.body` from the report output. Use `processed_raw_punches.duplicates`, the unique rows in `punches`, and the clock fields to verify deduplication and correction.

## Simulated one-request outage and replay

This does not stop or disrupt the shared staging backend. A local proxy returns HTTP 500 for the first punch upload, then forwards subsequent requests to staging:

```powershell
# Terminal 1: keep this running while the simulator sends the buffered upload.
node scripts/fake-machine-outage-proxy.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com 3301

# Terminal 2: first upload gets the simulated 500; the exact same buffered batch retries through to staging.
node scripts/fake-machine.mjs http://127.0.0.1:3301 FAKE-STAGING-OUTAGE --backlog=3 --twice
```

Stop the proxy with Ctrl+C after the simulator finishes. The report helper runs a read-only query task and prints raw bytes, processed punch rows, quota usage, jobs and failures:

```powershell
./scripts/staging-db-report.ps1
```

For payment verification, pass both `-PaymentId` and `-InstituteId` to report a single RLS-scoped payment row count.

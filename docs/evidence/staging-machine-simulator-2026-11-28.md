# Staging attendance simulator attempt — 28 November 2026

Verification time: 2026-11-28 19:32 IST (Asia/Kolkata). Target: `http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com`.

Commands run from the repository:

```powershell
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-STAGING-DEDUP --twice
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-STAGING-CLOCK --clock-offset-minutes=120
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-STAGING-BACKLOG --backlog=3
```

Observed for each request: handshake `HTTP 200`, poll `HTTP 200`; punch uploads returned `HTTP 500 body="ERROR"`. The duplicate upload was attempted twice; the wrong-clock upload used a +120-minute offset; the backlog upload included three punches dated roughly three hours earlier. Since uploads were rejected, these attempts provide no evidence of raw storage, deduplication, clock correction, or replay in staging.

AWS inspection found no RDS instances in `ap-southeast-2`, no S3 bucket whose name contains `crm`, and Terraform state lists no database or storage resources. The deployment health endpoint is healthy, but the punch route cannot persist without its database. Do not treat these failed uploads as successful feature runs.

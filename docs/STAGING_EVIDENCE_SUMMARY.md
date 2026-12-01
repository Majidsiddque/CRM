# Staging Evidence Summary (Redacted)

Date of recorded staging experiments: 2026-11-30
Source documents: `EXPERIMENT_RESULTS.md`, `docs/experiment-status.json`, `docs/evidence/staging-attendance-2026-11-30.md`, `docs/evidence/staging-video-storage-2026-11-30.md`, `docs/evidence/staging-payments-2026-11-30.md`, `docs/evidence/infrastructure-apply.md`.

> **Redaction note:** Seven temporary root-level and Terraform plan artifacts (`big.mp4`, `over.mp4`, `test.mp4`, `resp_big.json`, `resp_over.json`, `report.json`, and `infra/staging/plan.txt`) were removed from the repository because they contained dummy upload binaries and raw operational metadata (client IP addresses, request headers, trace IDs, ALB hostnames, AWS account IDs, Secrets Manager ARNs, and VPC/subnet/security-group identifiers). All such identifiers are omitted here.

## Experiment Status Overview

| Area | Status | What Was Verified | What Remains Blocked or Unverified |
| --- | --- | --- | --- |
| **Attendance machines** | **Completed (simulator only)** | Synthetic simulator runs against the staging receiver passed normal upload (3 punches), duplicate resend suppression (0 duplicate rows on resend), +90-minute clock-drift correction, and a 20-punch outage backlog sent twice (20 clean rows total). | **Physical attendance device** has not been tested. |
| **Payments** | **Completed (synthetic webhook only)** | Application-level synthetic `payment_link.paid` webhook signed with the staging TEST secret returned `recorded` on first delivery, `duplicate` on identical replay (1 database row), and HTTP 401 on invalid signature. | **Real Razorpay TEST checkout and live HTTPS webhook delivery** have not been tested (staging ALB was HTTP-only at capture). |
| **Video and storage** | **Blocked / Unverified** | Earlier quota-refusal responses (`storage limit reached` at 50 MiB / `52,428,800` bytes) lacked complete raw run logs and remain unverified. | Three opaque UUID `video/mp4` objects (two 1 MiB, one 48 MiB; 50 MiB total) remain in the staging bucket at the 50 MiB application limit. **No objects were deleted**; fresh upload, playback, signed-link expiry, and quota checks are **blocked pending owner confirmation** to remove old test objects. *(Note: an earlier snapshot in the removed `report.json` showed `used_bytes: 0` only because it predated those uploads, not because cleanup occurred.)* |
| **Background jobs** | **Completed (retry & terminal failure)** | Measured 5 / 10 / 20 / 40-second retry backoff intervals and confirmed replay to terminal failure after 5 attempts. | None recorded beyond normal ongoing staging monitoring. |
| **Infrastructure provisioning** | **Provisioned (not an app deploy)** | Terraform apply in `ap-southeast-2` provisioned private encrypted RDS PostgreSQL (`db.t4g.micro`), private S3 video bucket with public access block enabled, ECS Fargate service, and Secrets Manager metadata containers (25 added, 3 changed, 0 destroyed). | Provisioning infrastructure is distinct from deploying the integrated application, running unified database migrations, and enabling HTTPS/ACM. |

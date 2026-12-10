# Current staging health and deployment check — 10 December 2026

AWS CLI identity check succeeded for account `355437694136` in `ap-southeast-2`.

| Check | Current result |
|---|---|
| ECS cluster `crm-staging` | ACTIVE; one running task |
| Backend service | ACTIVE; task definition `crm-staging-backend:21`; one desired/running task |
| Running image | `c04cb5d1283ced9e6f91c76dcc8a777c2d5ac490-1` |
| `GET /health` | HTTP 200, `{"status":"running"}` |
| `GET /ready` | HTTP 200, database available |
| Load balancer listeners | HTTP:80 only; no HTTPS certificate/listener |
| Task secrets | `DATABASE_URL`, ops token and three Razorpay values; no auth DB/JWT or attendance device token references |
| Secrets Manager | Attendance-device-token secret exists; auth DB/JWT secrets do not appear in the staging secret-name listing |
| Video bucket | 3 existing objects totaling 52,428,800 bytes (50 MiB), equal to the configured quota |

No deploy, database migration, object upload, or deletion was performed. The staging checks are read-only. The old HTTP-only task must not receive real attendance or authentication traffic; a valid staging domain/certificate and auth configuration are still needed for a secure rollout.

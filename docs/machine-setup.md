# Attendance machine setup and debug sheet

The physical machine has not arrived and its manufacturer/model, serial, and sample packet are unknown. The simulator is the current software stand-in. Menu names vary by make/model, so use these connection values in the device's ADMS/Push/Cloud Server settings when available; confirm against the device manual before saving.

| Machine field | Staging value |
| --- | --- |
| Protocol / mode | HTTP push (ADMS/Push) |
| Server host | `crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com` |
| Port | `80` |
| Path / endpoint | `/iclock/cdata` |
| Serial number | The exact serial printed on the machine; not supplied yet |
| Punch table | `ATTLOG` |
| Device timezone | `Asia/Kolkata` unless the real device is configured for another timezone |

The staging address is HTTP-only. Use synthetic test data only; never send real employee punches over this endpoint. Do not configure the physical device until it arrives and its serial/model and network path are confirmed. The parser accepts tab-separated ATTLOG rows, but the real payload format remains unverified until you provide a sample.

## Inspect the exact request

The receiving endpoint stores raw request bytes, headers, method, URL, and device serial in `raw_punches` before parsing. For temporary stdout/CloudWatch diagnostics, deploy with `MACHINE_DEBUG_LOG=1`. Each structured log line contains request metadata and a base64 chunk of the exact body bytes; join chunks with the same `requestId` in ascending `chunkIndex`, then base64-decode them. Authorization, cookie, `x-ops-token`, and `x-api-key` headers are redacted. Turn this flag off after synthetic troubleshooting. Avoid debug logging real employee data.

## Simulator checks

After deployment, confirm `GET /ready` returns `{"status":"running","database":"available"}`. From the repository root:

```powershell
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-STAGING-DEDUP --twice
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-STAGING-CLOCK --clock-offset-minutes=120
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-STAGING-BACKLOG --backlog=3
```

For a one-request simulated outage, keep the local proxy running in terminal 1, then send the buffered duplicate batch through it in terminal 2:

```powershell
node scripts/fake-machine-outage-proxy.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com 3301
node scripts/fake-machine.mjs http://127.0.0.1:3301 FAKE-STAGING-OUTAGE --backlog=3 --twice
```

Use `./scripts/staging-db-report.ps1` to inspect raw bodies, processed punches, and clock corrections. It runs a read-only report task.

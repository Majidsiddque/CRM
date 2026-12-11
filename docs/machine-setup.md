# Attendance machine setup and debug sheet

**Confirmed 11 December 2026: no real attendance machine exists yet.** Every device that has ever contacted staging (all CloudWatch logs still retained) used a simulator or CI serial (`FAKE-…`, `CI-…`). The manufacturer/model, serial, and sample packet are unknown. The current stand-in is a runnable software simulator. To run it locally, put the same synthetic `ATTENDANCE_DEVICE_TOKEN` in `.env` that the API uses, start the CRM, then run `npm run attendance:simulator -- http://127.0.0.1:3000 FAKE-0001 --twice`. The simulator performs the device handshake and sends punches; options include `--clock-offset-minutes=90` and `--backlog=5`.

For a physical machine later, menu names vary by make/model. Use these connection values in the device's ADMS/Push/Cloud Server settings when available; confirm them against the device manual before saving.

| Machine field | Staging value |
| --- | --- |
| Protocol / mode | HTTP push (ADMS/Push) |
| Server host | `<STAGING_ALB_HOSTNAME>` |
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
node scripts/fake-machine.mjs http://<STAGING_ALB_HOSTNAME> FAKE-STAGING-DEDUP --twice
node scripts/fake-machine.mjs http://<STAGING_ALB_HOSTNAME> FAKE-STAGING-CLOCK --clock-offset-minutes=120
node scripts/fake-machine.mjs http://<STAGING_ALB_HOSTNAME> FAKE-STAGING-BACKLOG --backlog=3
```

For a one-request simulated outage, keep the local proxy running in terminal 1, then send the buffered duplicate batch through it in terminal 2:

```powershell
node scripts/fake-machine-outage-proxy.mjs http://<STAGING_ALB_HOSTNAME> 3301
node scripts/fake-machine.mjs http://127.0.0.1:3301 FAKE-STAGING-OUTAGE --backlog=3 --twice
```

Use `./scripts/staging-db-report.ps1` to inspect raw bodies, processed punches, and clock corrections. It runs a read-only report task.

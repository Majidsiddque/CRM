# Staging attendance experiment — 2026-11-30

**Verdict: PASS for simulator scenarios.** These are synthetic punches sent to the live staging receiver. The real physical device has not been used.

## Commands and HTTP output

Target: `http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com`; serial: `FAKE-1130`.

```powershell
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-1130
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-1130 --twice
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-1130 --clock-offset-minutes=90 --live=4
node scripts/fake-machine.mjs http://crm-staging-alb-2117377061.ap-southeast-2.elb.amazonaws.com FAKE-1130 --backlog=20 --twice
./scripts/staging-db-report.ps1
```

Every handshake, upload, and poll returned HTTP 200; every upload returned `OK`. Complete simulator output is in [staging-attendance-commands-2026-11-30.txt](staging-attendance-commands-2026-11-30.txt). The read-only report task exited 0; complete raw report output is in [staging-db-report-2026-11-30.txt](staging-db-report-2026-11-30.txt), generated at `2026-11-30T16:46:44.070Z`.

## Database confirmations

| Scenario | Raw IDs | Reported inserts / duplicates | Result |
| --- | --- | --- | --- |
| Normal three-punch upload | 42 | 3 / 0 | 3 clean rows |
| Same three-punch upload twice | 43, 44 | First 3 / 0; repeat 0 / 3 | Exactly one row per punch; 3 rows for raw 43 and 0 for raw 44 |
| Clock +90 minutes, four live punches | 45–48 | 4 clean rows | All four corrected; offsets `-5399` to `-5400` seconds |
| Twenty-punch backlog sent twice | 49, 50 | First 20 / 0; repeat 0 / 20 | Exactly 20 clean rows total, not 40 |

Clock example from the report: machine wall time `2026-11-30 23:45:51` (Asia/Kolkata), interpreted UTC `18:15:51Z`, offset `-5399` seconds, corrected time `16:45:52Z`. This matches the receiver time `16:45:52Z` for that punch. The other clock rows are in the raw report.

**Exact DB query output:** The saved report records `raw_punch_id`, `lines`, `inserted`, and `duplicates` for every scenario. Normal id 42: `3, 3, 0`; duplicate ids 43/44: `3,3,0` and `3,0,3`; backlog ids 49/50: `20,20,0` and `20,0,20`. This is the evidence for all three required confirmations.

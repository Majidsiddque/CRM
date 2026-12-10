# Local attendance simulator experiment — 10 December 2026

Ran the repository's `scripts/fake-machine.mjs` against the production-mode CRM API and a disposable PostgreSQL 19 cluster on localhost. The machine token and database passwords were temporary local values and are not recorded here. The outage proxy returned HTTP 500 for the first punch request and forwarded the simulator's resend.

| Scenario | Simulator result | Database result |
|---|---|---|
| Duplicate resend | Both uploads HTTP 200 | 2 raw uploads, 3 unique punches; second raw upload recorded 3 duplicates |
| Simulated outage and retry | First upload HTTP 500, resend HTTP 200 | 1 raw upload, 3 punches |
| Clock 90 minutes ahead | Three live punches HTTP 200 | Clock correction −5,400 seconds; corrected punch recorded |
| Five-punch outage backlog | Upload HTTP 200 | 1 raw upload, 5 punches flagged late (maximum lag 10,801 seconds) |
| Missing device token | Handshake rejected | HTTP 401 |

Final verification query returned `ATTENDANCE_E2E=PASS`. This completes the simulator experiment against the local build. It does not verify a physical device or the current staging deployment.

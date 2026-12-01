# Staging signed webhook duplicate check — 1 December 2026

Target version: latest remote `main` matched the successful deployment recorded in `docs/evidence/ci-isolation-2026-12-01.md`.

Command: `node scripts/send-test-webhook.mjs [staging base URL]` using the configured TEST webhook secret from `.env`; secret and base URL were not printed or saved.
Raw script output (redacted):
```
delivery 1: HTTP 200 { status: 'recorded', newEvent: true }
delivery 2: HTTP 200 { status: 'duplicate', newEvent: false }
C:\Users\salon\Downloads\CRM\CRM-main-final-v2\CRM-main\node_modules\pg-pool\index.js:45
    Error.captureStackTrace(err)
          ^

Error: connect ECONNREFUSED <PLACEHOLDER>:55432
    at C:\Users\salon\Downloads\CRM\CRM-main-final-v2\CRM-main\node_modules\pg-pool\index.js:45:11
    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)
    at async file:///C:/Users/salon/Downloads/CRM/CRM-main-final-v2/CRM-main/scripts/send-test-webhook.mjs:70:16 {
  errno: -4078,
  code: 'ECONNREFUSED',
  syscall: 'connect',
  address: '<PLACEHOLDER>',
  port: 55432
}

Node.js v20.20.2
```
Exit code: 1

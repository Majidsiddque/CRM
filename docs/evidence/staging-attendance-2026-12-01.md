# Staging attendance simulator — 1 December 2026

Status: **BLOCKED**. No attendance simulator requests were sent today because the deployed task definition had no `ATTENDANCE_DEVICE_TOKEN` entry in either its plain environment or secrets list, and no matching attendance/device secret was present in the staging secret-name lookup. No token value was printed or saved.

Raw configuration check output:
```text
ATTENDANCE_TOKEN_IN_TASK_ENV=False
ATTENDANCE_TOKEN_IN_TASK_SECRETS=False
ATTENDANCE_SECRET_NAMES=0
```

The requested normal punch, duplicate resend, +90-minute clock, and 20-punch backlog scenarios therefore remain unverified on the deployed version. Prior simulator evidence is dated 30 November and was not repeated today.

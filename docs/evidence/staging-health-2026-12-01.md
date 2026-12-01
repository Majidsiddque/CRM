# Staging health checks — 1 December 2026

Version context: the remote main commit matched the most recent successful build and deploy-staging run recorded in `docs/evidence/ci-isolation-2026-12-01.md`.

Raw HTTP result fields (request URLs and redirect hostnames omitted per redaction rules):
HTTP /health status=200 body_bytes=20
body={"status":"running"}
HTTP /ready status=200 body_bytes=43
body={"status":"running","database":"available"}
HTTPS probe: no HTTPS redirect target was returned by the HTTP response.

Initial endpoint-discovery attempt: BLOCKED by a local PowerShell script error.
Raw error: `Cannot overwrite variable Host because it is read-only or constant.`
The variable was renamed and endpoint discovery then succeeded; the HTTP probes above are the successful retry.

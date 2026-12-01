# CI and branch protection check — 1 December 2026

## Build and deploy workflow definition
Command: `Select-String .github/workflows/ci.yml -Pattern 'test:isolation|deploy-staging|needs:|build:'`
Raw output:
.github/workflows/ci.yml:13:  build:
.github/workflows/ci.yml:93:        run: npm run test:isolation
.github/workflows/ci.yml:119:  deploy-staging:
.github/workflows/ci.yml:120:    needs: build

Conclusion: the checked-in workflow runs `npm run test:isolation` inside `build`, and `deploy-staging` has `needs: build`.

## GitHub Actions API
Command: `Invoke-RestMethod https://api.github.com/repos/Majidsiddque/CRM/actions/runs?per_page=10` with fields limited to name, status, conclusion, branch, event, timestamps, and commit SHA.
Raw API output (most recent runs at the time of this check):
```json
[{"name":"Build and Quality Checks","status":"completed","conclusion":"success","head_branch":"main","event":"push","created_at":"2026-12-01T12:53:52Z","updated_at":"2026-12-01T12:55:59Z","head_sha":"56f772a79b83fcb2a05c62559360c969535d4b38"},{"name":"Build and Quality Checks","status":"completed","conclusion":"success","head_branch":"feature/phase-3-local-development","event":"pull_request","created_at":"2026-12-01T12:49:31Z","updated_at":"2026-12-01T12:51:02Z","head_sha":"44fe14d7a0d130076e0327c66c8e9285b2c18d8c"},{"name":"Build and Quality Checks","status":"completed","conclusion":"success","head_branch":"main","event":"push","created_at":"2026-12-01T12:24:09Z","updated_at":"2026-12-01T12:26:13Z","head_sha":"bed94bd7cb9e625f733f57c09984a994ee9d7e24"},{"name":"Build and Quality Checks","status":"completed","conclusion":"success","head_branch":"main","event":"push","created_at":"2026-12-01T12:20:58Z","updated_at":"2026-12-01T12:22:59Z","head_sha":"276e7e82f4fa6499a8ff9346d18f69f44f773f90"},{"name":"Build and Quality Checks","status":"completed","conclusion":"success","head_branch":"integrate/auth-messaging-with-main","event":"pull_request","created_at":"2026-12-01T12:20:41Z","updated_at":"2026-12-01T12:22:09Z","head_sha":"c0cfc7bd79b5c9934a35bd21e354e3472f5340be"},{"name":"Build and Quality Checks","status":"completed","conclusion":"failure","head_branch":"main","event":"push","created_at":"2026-12-01T12:10:59Z","updated_at":"2026-12-01T12:13:13Z","head_sha":"2fc29176c21d7900d6272c108186b177288e205e"},{"name":"Build and Quality Checks","status":"completed","conclusion":"failure","head_branch":"main","event":"push","created_at":"2026-12-01T11:36:27Z","updated_at":"2026-12-01T11:38:40Z","head_sha":"8faaf8385f3ea7d0de6654484364ca255385e2dd"},{"name":"Build and Quality Checks","status":"completed","conclusion":"success","head_branch":"integrate/auth-messaging-with-main","event":"pull_request","created_at":"2026-12-01T11:16:19Z","updated_at":"2026-12-01T11:17:47Z","head_sha":"a9512522248784afc23c48105abcd18c10b0d28f"},{"name":"Build and Quality Checks","status":"completed","conclusion":"failure","head_branch":"integrate/auth-messaging-with-main","event":"pull_request","created_at":"2026-12-01T10:28:25Z","updated_at":"2026-12-01T10:29:26Z","head_sha":"b1e2692d99ab7c134c52a586d6726490b5f540df"},{"name":"Build and Quality Checks","status":"completed","conclusion":"success","head_branch":"main","event":"push","created_at":"2026-12-01T05:27:43Z","updated_at":"2026-12-01T05:33:02Z","head_sha":"c04cb5d1283ced9e6f91c76dcc8a777c2d5ac490"}]
```

This response predates the requested push; results for that push will be recorded separately below.

## Branch protection
Command: `Invoke-WebRequest https://api.github.com/repos/Majidsiddque/CRM/branches/main/protection`
Raw error: `Response status code does not indicate success: 401 (Unauthorized).` HTTP status: `401`.
Status: UNVERIFIED. Whether `build` is required for `main` could not be checked with available access. No settings were changed.


## Latest existing remote run (before local commit)
Command: GitHub Actions REST API runs endpoint followed by the selected run's jobs endpoint; returned fields are limited to run metadata and job name/status/conclusion/timestamps.
Raw API output:
``json
{"latest_main_push":{"name":"Build and Quality Checks","status":"completed","conclusion":"success","head_branch":"main","event":"push","created_at":"2026-12-01T12:53:52Z","updated_at":"2026-12-01T12:55:59Z","head_sha":"56f772a79b83fcb2a05c62559360c969535d4b38"},"jobs":[{"name":"build","status":"completed","conclusion":"success","started_at":"2026-12-01T12:53:55Z","completed_at":"2026-12-01T12:55:23Z"},{"name":"deploy-staging","status":"completed","conclusion":"success","started_at":"2026-12-01T12:55:25Z","completed_at":"2026-12-01T12:55:58Z"}]}
``

## Push attempt
Command: `git push origin main` (terminal prompts disabled)
Raw output:
      1 [main] sh (16716) C:\Program Files\Git\usr\bin\sh.exe: *** fatal error - NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0S5-1888ae32e00d56aa): 0xC0000022
error: waitpid for git credential-manager get failed: No child processes
fatal: could not read Username for 'https://github.com': terminal prompts disabled
PUSH_EXIT=128

Status: BLOCKED. The local commit was not pushed. No Actions run or deploy was triggered by this commit.

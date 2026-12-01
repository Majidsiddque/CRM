# CI, push, and branch protection evidence — 2026-11-30

The workflow runs `npm run test:isolation` in the `build` job. `deploy-staging` has `needs: build`.

The latest run currently visible on GitHub is for remote `main` commit `494aecc8eb91250ea2532ad8ea8d44e9d42f2aa6`, not the two newer local commits. Run: https://github.com/Majidsiddque/CRM/actions/runs/46462815930

Raw GitHub API job results:

```json
[
  {"name":"build","status":"completed","conclusion":"success","url":"https://github.com/Majidsiddque/CRM/actions/runs/46462815930/job/<PLACEHOLDER>"},
  {"name":"deploy-staging","status":"completed","conclusion":"success","url":"https://github.com/Majidsiddque/CRM/actions/runs/46462815930/job/<PLACEHOLDER>"}
]
```

Push was attempted after commit `c95a00f`. It failed before authentication:

```text
sh: *** fatal error - NtCreateDirectoryObject(\\BaseNamedObjects\\msys-2.0S5-1888ae32e00d56aa): 0xC0000022
error: waitpid for git credential-manager get failed: No child processes
bash: *** fatal error - NtCreateDirectoryObject(\\BaseNamedObjects\\msys-2.0S5-1888ae32e00d56aa): 0xC0000022
fatal: could not read Username for 'https://github.com': No such file or directory
gh CLI is not installed.
```

Therefore no Actions run exists yet for local commits `86f9d72` or `c95a00f`. To authenticate/push from PowerShell:

```powershell
winget install --id GitHub.cli
gh auth login -h github.com -p https -w
gh auth setup-git
git push origin main
```

Then wait for the push run and record its `build` and `deploy-staging` jobs. Branch protection remains UNVERIFIED: the unauthenticated branch-protection API returned HTTP 401; no claim is made that the check is required by repository settings.

# CI and branch protection verification — 2026-11-30

The workflow triggers on pushes and pull requests targeting `main`. `npm run test:isolation` is a named step in the `build` job; `deploy-staging` declares `needs: build`, and its deploy steps cannot run until build succeeds.

The GitHub Actions REST API returned the latest run as `completed` / `success`, for main commit `494aecc8eb91250ea2532ad8ea8d44e9d42f2aa6`: https://github.com/Majidsiddque/CRM/actions/runs/46462815930. This is evidence for that commit only; it does not include changes in this working tree.

Branch protection is **UNVERIFIED**. An unauthenticated request to `GET /repos/Majidsiddque/CRM/branches/main/protection` returned HTTP 401. `gh` is not installed in this environment, so `scripts/protect-main.sh` could not be run. A repository admin must authenticate GitHub CLI and run `scripts/protect-main.sh Majidsiddque/CRM`, or configure Settings → Branches → main rule → Require status checks → select `build`; then verify the API requires `build` before merge.

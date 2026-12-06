# Local verification — 6 December 2026

Repository: `C:\Users\salon\Downloads\CRM\CRM-main-final-v2\CRM-main`

No application logic or test code was changed. The requested tenant-guard adjustment is already present in `tests/tenant-guard.test.ts`: it sets and restores `ATTENDANCE_DEVICE_TOKEN`, expands route path arrays, and uses a typed Express router stack. The machine routes remain outside the public route list.

## Commands and raw outputs

```text
PS> npm ci
npm error code EPERM
npm error syscall rmdir
npm error path ...\node_modules\.vite-temp
npm error errno -4048
npm error [Error: EPERM: operation not permitted, rmdir '...\node_modules\.vite-temp']
Exit code: 1
```

After running with the required write access, the dependency installation reached the native `argon2` build and failed:

```text
npm error path ...\node_modules\argon2
npm error command ... node-gyp-build
gyp info using node@20.20.2 | win32 | x64
gyp info find VS unknown version "undefined" found at "C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools"
gyp ERR! find VS could not find a version of Visual Studio 2017 or newer to use
gyp ERR! find VS You need to install the latest version of Visual Studio including the "Desktop development with C++" workload.
Exit code: 1
```

The dependency tree was restored for static checks with `npm ci --ignore-scripts`:

```text
added 264 packages, and audited 265 packages in 37s
77 packages are looking for funding
1 low severity vulnerability
Exit code: 0
```

```text
PS> npm run lint
> app@1.0.0 lint
> eslint .
Exit code: 0

PS> npm run typecheck
> app@1.0.0 typecheck
> tsc --noEmit
Exit code: 0

PS> npm run test:all
> app@1.0.0 test:all
> vitest run
Error: TEST_DATABASE_URL is not set. Tests refuse to run without an explicit disposable test database (see TESTING.md). DATABASE_URL is never used by tests.
Exit code: 1

PS> npm run test:isolation
> app@1.0.0 test:isolation
> vitest run tests/isolation.test.ts tests/experiment-isolation.test.ts tests/tenant-guard.test.ts
Error: TEST_DATABASE_URL is not set. Tests refuse to run without an explicit disposable test database (see TESTING.md). DATABASE_URL is never used by tests.
Exit code: 1

PS> npm run build
> app@1.0.0 build
> tsc
Exit code: 0
```

Database prerequisites:

```text
docker --version
Docker version 29.9.3, build 5457199

docker ps
permission denied while trying to connect to the Docker API at npipe:////./pipe/dockerDesktopLinuxEngine

TCP 127.0.0.1:55433 (TESTING.md disposable database): False
TCP localhost:5432 (TESTING.md GitHub Actions database): False
```

AWS preflight:

```text
aws --version
aws-cli/2.42.4 Python/3.14.10 Windows/11 exe/AMD64

aws sts get-caller-identity --output json
aws: [ERROR]: Could not connect to the endpoint URL: "https://sts.ap-southeast-2.amazonaws.com/"
```

The build, lint, and typecheck passed locally on 6 December. Database-backed tests did not execute because no approved isolated test database was available. The first `npm ci` could not clean a locked directory; the elevated retry then showed the missing Visual Studio C++ toolchain for `argon2`. The successful `--ignore-scripts` install supports static checks only.


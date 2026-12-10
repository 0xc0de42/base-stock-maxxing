# Testing guide

Run `npm run setup` from the repository root first. Maintained scripts and tests
use TypeScript, executed by the pinned tsx loader and checked separately with
`npm run typecheck:tools`. Package commands register the loader automatically.

| Directory | Purpose | Entry point / prerequisites |
| --- | --- | --- |
| tests/unit/frontend | Frontend unit and regression tests | `npm run test:frontend` |
| tests/unit/demo | Demo funding/settings checks | `npm run test:tooling` |
| tests/unit/tooling | Loader, journals, runtime and inventory regression tests | `npm run test:tooling` |
| tests/integration | Local common/native chain fixtures, demo transfer test | `npm --prefix frontend run test:chain`, `npm --prefix frontend run test:native-chain` |
| tests/browser | Playwright UI checks | Browser installed; some need a running app and explicit fixtures |
| tests/fork/cases | Shared fixtures and named fork scenarios | `npm run qa:fork -- --help` |
| tests/archive | Dated debugging and acceptance investigations | Historical only; excluded from default validation |
| contracts/test | Hardhat contract tests | `npm --prefix contracts test` |

`npm run validate` runs strict tooling typecheck, contract export/tests/size checks, frontend TypeScript,
frontend regression tests, tooling/layout checks, local chain integrations and a
production build. Contract tests with explicit external-fork prerequisites may
skip. This command does not claim a fresh full two-venue archive-fork matrix.

Install browser binaries with `npx playwright install chromium`. For the funded
demo's browser smoke:

```sh
FRONTEND_URL=http://127.0.0.1:3000 node --import ./scripts/register.mjs tests/browser/demo-images.browser.mts
```

Use package entrypoints for the browser bundles which depend on frontend working
directory: `npm --prefix frontend run test:hydration`, `test:browser`,
`test:browser:wallet`, or `test:browser:live`. Fixture-dependent tests document their
own environment variables; do not point state-mutating fork tests at a demo you
want to preserve. The [fork scenario guide](FORK-SCENARIOS.md) retains the named
acceptance matrix and fixture preparation commands.

## Demo lifecycle regression

```sh
# Fresh disposable Compose project, six historical + one live portfolio,
# all four seeded asset transfers, full recreation and no-refill fingerprint:
sh docker/smoke.sh
# Full historical scenario:
DEMO_HISTORY=96 DEMO_LIVE_COUNT=0 sh docker/smoke.sh
```

For a host run, select an unused DEMO_STATE_DIR and ports, start `npm run demo:local`,
then run `npm run demo:local -- verify` with the same environment. Ctrl+C and start
again to verify preserved state. `scripts/demo/demo-fingerprint.cts` compares all
20 balances/nonces plus funding records and journals; set LOCAL_BASE_RPC_URL and
DEMO_STATE_DIR explicitly when invoking it directly.

## Evidence policy

Git and Docker ignore test-results, playwright-report, coverage, caches and local
state. No generated test-results files are tracked. Publish raw evidence as CI
artifacts; retain small summaries with revision, command, scope, pass/fail/skip
counts and limitations in maintained documentation. Historical plans may cite
local evidence that is unavailable in a fresh clone. Never silently convert such
citations into claims that a test passed on the current revision.

Unit inventories are checked against `tests/baselines`. See the
[TypeScript migration notes](../maintenance/TYPESCRIPT-MIGRATION.md) for coverage
and intentional JavaScript boundaries.

# Tooling and test TypeScript migration

## Implementation

Maintained scripts and tests now use TypeScript. ESM entrypoints use `.mts`;
CommonJS and Hardhat-facing entrypoints use `.cts`. Existing application and demo
`.ts` sources keep their format. Root module semantics have not changed.

The root package pins TypeScript 5.9.3, tsx 4.23.15 and Node 22 types. Commands
register `scripts/register.mjs` before executing TypeScript. The loader propagates
through `NODE_OPTIONS` to child Node and Hardhat processes, using an absolute file
URL so paths with spaces work. `scripts/run.cjs` remains a small JavaScript
bootstrap: a fresh checkout can run `npm run setup` before tsx is installed.

`tsconfig.tools.json` checks all maintained scripts, unit tests, browser tests,
integration tests and fork scenarios with strict NodeNext checking and no emit.
The frontend configuration now owns only Next.js sources. Runtime execution with
tsx does not replace the separate compiler check. The production demo continues
to use esbuild bundles; Docker installs the pinned root runner as well.

Hardhat, plugins and Solidity compiler resolution remain owned by `contracts`.
The pinned `scripts/contracts/plan-clanker.cjs` is unchanged because its bytes are
checked against the published planner. Archived investigations, vendored sources
and the existing Hardhat JavaScript test suite are outside the conversion scope.

## Types and boundaries

Shared types cover demo settings, account allocations, funding reports,
deployment records, fork contexts, wallet requests, transaction envelopes and
receipt evidence. Funding report parsing checks persisted values before use.
Browser bridges distinguish requests from transaction observations. Raw monetary
amounts stay bigint, and persisted decimal amounts remain strings.

Test fixtures use complete domain objects where needed, explicit partial doubles
for SDK providers, and checked helpers for unknown JSON/event evidence. Backend
scenarios use public APIs and injected signer resolvers instead of private field
mutation. Valuation, registered-backing and dual-runtime tests import typed
modules directly; tests that exercise bundling or dependency mocks retain their
loaders. Dynamic contract ABI calls remain explicit ethers boundaries.

Playwright pages share a small runtime initializer for the function-name helper
that tsx emits inside serialized callbacks. It is installed in the current
document and subsequent navigations, avoiding missing-helper errors in the
browser without changing application code.

## Regression coverage

The unit runner discovers `.cts`/`.mts` tests and compares a checked-in inventory of
file stems, test names, nesting, skips and todos. Renaming an extension cannot
silently remove a test. Duplicate JS/TS copies, empty suites and missing cases
fail validation. Updating an inventory requires an explicit `--update-baseline`
and a reviewed baseline diff.

Current inventories contain 171 frontend cases (one intentional skip), 10 demo
cases and 18 tooling cases. Added preparation coverage includes:

- ESM/CJS loading, paths with spaces, JSON/esbuild boundaries, child processes and
  contracts-package Hardhat resolution.
- Funding report versions, account/asset consistency, changed receipts and
  no-write replay of a completed funding report.
- Interrupted bootstrap/population journals, lock recovery, budget refusal and
  prevention of transaction replay.
- Wrong-chain RPCs, missing or failed Anvil processes, shutdown signals and
  occupied host ports.

Run `npm run validate` for strict checks, contract validation, inventory-checked
unit suites, local Clanker/Bankr lifecycle integrations and the production build.
See [the testing guide](../testing/README.md) for browser and fork fixtures, and
`sh docker/smoke.sh` for isolated Compose startup/recreation checks.

The CI matrix covers Node 22 and 24 on Ubuntu and macOS. Adding a matrix is not
proof of an actual Mac run. Archive-provider fork scenarios remain explicit
opt-in checks; their compilation does not imply they were executed. Local chain
fixtures use the documented native adapter/pricing mocks.

## Validation recorded on 2026-12-10

On Linux AMD64, Node 24.14.1:

- `npm run validate`: passed, including strict tooling/frontend checks, 100
  contract tests (two external-fork tests pending), 198 passing unit tests (one
  intentional frontend skip), both venue lifecycle fixtures, native Clanker
  integration, layout checks and production build.
- Node 22.24.0: all unit inventories passed; the frontend suite was repeated after
  switching the three pure modules to direct imports.
- Browser checks: Chromium and Firefox hydration/reduced motion; controlled
  Quick Buy wallet continuation/replacement; desktop/mobile navigation; minted
  portfolio artwork and decoding of all 96 bundled images.
- Host demo: fresh isolated fork, 20 funded accounts, six historical plus one live
  portfolio, ETH/USDC/USDT/WETH transfers, restart with identical balances,
  nonces, funding records and population journals.
- Compose: fresh build and isolated project with the same seven-portfolio scope,
  all four asset transfers, full container recreation, unchanged fingerprint and
  persistent metadata. Test containers and volumes were removed afterward.

The existing `fusion-demo-funded` deployment was preserved. No physical Mac or
full provider-dependent dual-venue scenario matrix was run. The macOS CI jobs
are configured but have not been executed as part of this local validation.

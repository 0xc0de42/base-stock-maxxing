# JavaScript tooling to TypeScript: follow-up refactor

## Status and scope

The repository cleanup is complete structurally; JavaScript-to-TypeScript
conversion is intentionally deferred. Existing `.mjs` and `.cjs` files retain
their module formats. Existing TypeScript application/demo helpers were moved
without converting JavaScript files. No new TypeScript runner is installed.

The root package now owns pinned ethers, esbuild and Playwright tooling. The
frontend and contracts retain their package manifests and lockfiles. Hardhat and
Solidity compiler loading explicitly use the contracts package so moving a tool
does not create a second Hardhat context. Root scripts and tests are organized by
purpose, and historical one-off investigations live in tests/archive.

## Target design

Use a separate root `tsconfig.tools.json` for scripts and maintained tests with
strict checking, Node module resolution and no emitted application output. Keep
Next.js JSX/bundler settings in frontend/tsconfig.json and Hardhat configuration
in the contracts package. Currently frontend typecheck also includes the moved
existing TS helpers; transfer that responsibility only once the tooling check
covers them. A TS execution runner does not replace `tsc --noEmit`.

Choose and pin one execution strategy in the first migration change:

- A TS-aware Node runner for development/tests, with production demo entrypoints
  bundled by the existing esbuild pipeline; or
- Explicit compilation before running Node, including a watch path for tools.

Evaluate the strategy on the supported Node 22–24 range and macOS before choosing.
Do not depend on unpinned global executables or implicit Node type stripping.
Preserve ESM where used; use `.cts` or a deliberate CJS boundary for Hardhat and
existing require-based tooling when needed. Do not change the root package's
module type globally as part of a filename rename.

## Types to introduce first

- Demo settings, public account records, asset allocations and funding reports.
- Chain/fork identity, confirmed receipts and persisted population journals.
- Parsed deployment manifests and supported issuance-model discriminated unions.
- Fork fixture configuration, named scenario IDs and evidence results.
- EIP-1193 wallet requests, browser-injected wallet bridges and event logs.

Validate JSON, RPC replies and environment strings at runtime before assigning
these types. Keep monetary values as bigint/raw decimal strings with explicit
units; do not substitute JavaScript numbers. Preserve failure behavior for wrong
chain/account, changed receipts, incomplete journals and interrupted funding.

## Migration loop

For each batch: record the old command/test count, convert a small module group,
run strict typecheck, replay its tests, compare observable results and fix any
regression before proceeding. Keep every batch reviewable and executable.

1. **Pilot:** pure demo settings/account helpers plus their unit tests. Prove ESM/CJS,
   JSON imports, Node test discovery, esbuild bundles and package resolution.
2. **Operational commands:** environment loader, importers, report generator and
   demo lifecycle. Define shared configuration/report types and remove duplicated
   runtime assumptions. Re-run host and Compose startup/restart tests.
3. **Frontend unit tests:** replace repeated ad-hoc esbuild/`new Function` loaders
   with typed imports where isolation allows. Keep intentional dependency mocks
   and tests that specifically exercise packaged/bundled boundaries.
4. **Browser tests:** type injected wallet contracts, fixtures and page helpers.
   Keep browser and Node globals distinct. Re-run desktop and mobile paths.
5. **Fork and contract tooling:** convert maintained scenario fixtures and planners
   in groups, preserving receipt assertions, snapshot cleanup, bounds and explicit
   fork guards. Keep Hardhat package ownership and plugin resolution unchanged.
6. **Remove transitional machinery:** old runners, compatibility imports and
   temporary duplicate commands only after all callers and documentation migrate.

Archive scripts and vendored protocol/planner sources are excluded. Bring a
historical investigation back only after defining a portable, maintained fixture.
Do not rewrite provenance-sensitive vendored bytes merely to make lint pass.

## Acceptance

- Strict tooling typecheck passes without blanket `any`, `@ts-nocheck` or disabled
  strictness. Narrow unknown inputs and document genuinely dynamic boundaries.
- Root/package commands, Docker builds and documentation use the new entrypoints.
- Existing frontend and contract checks retain their coverage; no tests silently
  disappear because globs still target `.mjs` or `.cjs`.
- Local chain and applicable browser/fork checks pass with explicit fixture scope.
- Fresh host and Compose demos seed all 20 accounts, populate portfolios and
  preserve all asset balances/nonces/journals across restart without refilling.
- Recorded native/macOS checks distinguish actual hardware runs from Linux-only
  validation. Large provider-dependent scenarios remain opt-in, not silently skipped.

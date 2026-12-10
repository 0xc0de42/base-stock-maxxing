# Repository cleanup loop

Scope: reorganize documentation, operational tools and tests; consolidate demo
configuration; preserve behavior. JavaScript-to-TypeScript conversion is a
separate follow-up described in TYPESCRIPT-MIGRATION.md.

For each pass: identify the failing acceptance condition, make the smallest
coherent change, run its checks, record the result, and fix failures before
closing the pass. Do not mark unsupported historical scenarios as passing.

## Acceptance and iteration log

1. Documentation: archive superseded execution plans, preserve architecture and
   unresolved product work, repair links, and make Getting started demo-first.
2. Tooling: one operational scripts tree, separate test categories, explicit
   dependencies and working package entrypoints after moves.
3. Configuration: root .env.example and consistent root-command environment
   loading; generated results and secrets remain outside Git/Docker contexts.
4. Verification: contract/frontend regression checks, build, isolated Compose
   demo and host demo, restart verification and documentation consistency.
5. Handoff: describe the final layout and an incremental TypeScript migration.

### Baseline

Seven root plans mix historical tasks, current architecture and QA instructions.
frontend/scripts contains 125 files (116 MJS, 5 CJS, 4 TS). Root node_modules
contains only an empty Prettier cache; frontend/contracts own separate lockfiles.
Results are already ignored and no test-results/playwright-report files are tracked.
Open product gates: authentic TST artwork, recurring gas overhead, and unsupported
GMONKEY routing. Cleanup does not close these product gates.

### Passes 1–3

Archived six root plans and four frontend milestone/demo documents. Retained the
fork matrix as a testing guide; extracted current architecture and unresolved
product gates. README now leads with Docker/native demo setup and root .env.example.
Operational JavaScript/TypeScript helpers moved under scripts; tests moved by
purpose, and dated investigations are explicitly historical. Added a pinned root
tooling package/lockfile, retained contracts-owned Hardhat/solc resolution, and
made root environment loading explicit. Existing result ignore rules are retained;
historical investigation sources are excluded from the Docker context.

First test replay exposed frontend-relative bundle paths and contract-owned
module resolution assumptions. Fixed these before continuing. Frontend replay:
170 passed, one existing skip. Demo tooling: five passed. Both common-venue local
chain fixtures and the Clanker native mock integration passed.

### Verification findings

Contract validation passed: 100 tests, two opt-in fork tests pending; exported
artifact size checks passed. A moved historical launch-funding browser script
failed because its fixture and selectors describe removed UI, not because of its
new path. Archived it explicitly and retained the failure here; did not change
product code or claim that scenario passed. The current dual-catalog browser
check passed, including mobile layout and venue-switch state.

### Demo and browser verification

Fresh host and Compose runs each created six historical and one live portfolio.
Both transferred ETH/USDC/USDT/WETH, verified all funding receipts and completed
journals, and preserved all 20 account balances/nonces and journals after restart.
Compose also recreated all containers and retained uploaded metadata. Host artwork
rendered and all 96 bundled images decoded. Chromium and Firefox loader hydration
checks passed. The full legacy browser integration initially refused to run while
the existing demo occupied its required port 8545; no live chain was overwritten.

Final validation caught a provenance checksum mismatch after CLI help paths and
Hardhat loading moved. Reviewed the three-line CLI-only diff, retained the old
source checksum in metadata, recorded the new source checksum and left the
vendored bytes/buildPlan checksum unchanged. The integrity test now also requires
the paired source to exist, rather than silently skipping it after a future move.

### Final validation

`npm run validate` passed end to end after the provenance correction: 100
contract tests passed (two opt-in fork cases pending), 170 frontend tests passed
(one existing skip), six tooling tests passed, layout/entrypoint/link/ignore checks
passed, both common-venue chain fixtures and native mock integration passed, and
TypeScript plus the production build passed. Validation ran on Linux, not physical
macOS. No JavaScript files were converted to TypeScript; the follow-up design is
[TYPESCRIPT-MIGRATION.md](TYPESCRIPT-MIGRATION.md).

### Completion

Rebuilt the final Compose image and recreated the existing funded demo on port
3000 without deleting volumes. All 96 portfolios, receipts, historical blocks,
funding records and images verified. The before/after fingerprint of all account
balances/nonces and journals matched. Both services are healthy; bootstrap and
population exited successfully. Final generated-doc consistency, layout checks
and diff whitespace checks passed. Cleanup is complete; TypeScript conversion
remains explicitly deferred to its migration document.

The follow-up TypeScript conversion is now implemented; see
[TYPESCRIPT-MIGRATION.md](TYPESCRIPT-MIGRATION.md). The checks above describe the
cleanup revision, not the later migration.

# Fusion backend and tooling

Start with the [repository map](../docs/architecture/REPOSITORY-MAP.md) for
runtime ownership, request flow, and the distinction between HTTP endpoints and
`src/catalog/trading-routes/`.

The dedicated catalog service lives under `src/` and runs separately from Next.js.
It owns versioned catalog provider fetching, aggregation, caching and HTTP serving.
The frontend proxies same-origin `/api/v1/load`, `/api/v1/assets`,
`/api/v1/assets/trending`, `/api/v1/assets/route-check` and `/api/v1/health` to this process.
Legacy backend routes remain under `frontend/app/api/` and live transaction adapters
remain under `frontend/src/fusion/live/server/`; this migration does not move those
transaction responsibilities. See [catalog architecture](../docs/architecture/CATALOG-SERVER.md).

Root `npm run dev`, `npm run build` and `npm run start` include the dedicated service.
Use `npm run dev:backend` to run only the service, or `npm run build:backend` followed
by `npm run start:backend`. The default port is 3001; set `CATALOG_PORT` and optionally
`CATALOG_HOST` in the process environment to change its binding. The root setup installs
its dependencies. The production bundle is `backend/dist/server.cjs`.

## Responsibilities

- Validate deployment manifests, chain identity, wallet/account inputs and raw
  JSON-RPC responses at the adapter boundary.
- Serve read-only configuration, RPC proxy, catalog search and metadata routes.
- Prepare account-bound launch, issuance, redemption, fee and native actions;
  simulation must complete before a funded transaction is offered.
- Keep raw monetary values as bigint and decimal persistence values as strings.
- Preserve partial data and typed outages instead of inventing prices, routes or
  balances. A blended catalog request is an outage when every requested source
  fails and no usable cache exists.
- Keep transaction review state bound to account, chain, deployment and block.
  Approval-required and ready-to-submit results are distinct states.

## Commands

From the repository root:

```sh
npm run dev
npm run typecheck:tools
npm run format:check:backend
npm run lint:backend
npm run demo:local
npm run qa:fork -- --help
npm run validate
```

`scripts/demo/` owns host and Compose lifecycle, account funding, population
journals, image metadata and restart verification. `scripts/contracts/` owns
fork startup, deployment records, route checks and native planner boundaries.
`tests/helpers/` contains typed wallet, event, receipt and fixture contracts.

## Transaction and catalog contracts

The browser persists the review identifier, action step, chain, account and
wallet hash before registration. Registration is idempotent, and reconnect
recovery uses the persisted hash if registration failed. Approval is recorded
as its own step; after confirmation the operation is prepared against the
confirmed block and simulated again. Clanker tax capabilities use the
intersection of venue policy and the FusionVault 1,000 bps ceiling, including
the first representable rate above 10% in tests.

Backend architecture is documented under `docs/architecture/`. Current runtime
tests and test inventories are documented in the root README.

Public discovery uses [load v2](../docs/architecture/LOAD-V2-COMPATIBILITY.md)
with bootstrap, hydration, replayable pages and revision polling. The unversioned
load and dedicated Trending contracts remain supported. Each source refreshes
independently; Fusion registration runs separately from valuation. The default
valuation cadence is sixty seconds, configurable with
`FUSION_VALUATION_INTERVAL_MS`. See [source refresh](../docs/architecture/SOURCE-REFRESH.md)
for bounds, freshness and measured local RPC cost. WebSocket transport remains outside this service.

The [indexed demo](../docs/architecture/CLANKER-VAULT-DEMO.md#indexed-local-deployment)
uses a persistent SQLite database for Base launch evidence. Check
`GET /api/v1/health` for `clankerIndex` coverage. With local registration
enabled, [route checks](../docs/architecture/CLANKER-VAULT-EXECUTION.md#on-demand-registration)
can submit transactions to the isolated Anvil fork using a demo verifier.

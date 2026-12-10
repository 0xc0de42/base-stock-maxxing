# Fusion backend and tooling

The repository does not have a separate deployed backend process yet. Backend
responsibilities are the Next.js server routes under `frontend/app/api/`, the
typed live adapters under `frontend/src/fusion/live/server/`, and the root
operational tooling under `scripts/`. This README names those boundaries so the
backend can become an independent service without changing its contracts.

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

The backend plan and scenario fixtures are under `docs/plans/`. Current runtime
tests and test inventories are documented in the root README.

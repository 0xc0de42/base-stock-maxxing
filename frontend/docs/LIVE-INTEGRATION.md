# Integration decisions and extension points

## One product model, independent native implementations

The confirmed deployment configuration selects native portfolios or the deposit index. In native mode the app creates a backend for each configured factory, reads both registries at a common block and selects the adapter by market ownership. The wizard’s venue choice applies to the portfolio being created. Source metadata identifies candidate constituents, and the selected executor determines how they can be purchased.

The original frontend already separated demo networking and UI transformations, but its data model included simulated balances, constant-product estimates and dollar-valued numbers. Those are not a valid on-chain interface for native V4 pools. The integrated live views use a dedicated exact-amount model under `src/fusion/live`. Existing brand, components and the complete original demo remain available. This keeps the existing design reviewable without treating demo calculations as transaction quotes.

## Common read/write contract

`LiveBackend.load(account?)` returns a block-bound raw snapshot. It discovers creation events from the confirmed deployment block, checks factory registration and verifies factory/vault/implementation wiring. `loadMarket` supplies recorded collateral, issuance inventory, outstanding shares, account shares, native pool key, committed asset routes, creator credit, and shareholder cash.

`prepareAction`, `quoteAction` and `prepareLaunch` produce `PreparedAction`. The plan binds the account, chain, factory, block/hash, deadline, normalized request and exact unsigned call. It contains bounded token approvals and simulation status. `approve` handles only approvals. `execute` and `executeLaunch` re-check the signer, chain, allowances, balance, block identity, expiry and full simulation before submitting through the wallet.

The executable plan is not serialized into browser storage. A JSON object copied from storage is not accepted as a retained engine plan. The minimum output from a pool trade or quote redemption is derived from a successful exact executor static call; a zero-minimum quote probe is never submitted. When allowance is needed to simulate, the flow returns an approval-only plan, then computes the final quote after approval.

## Native ports

The native venue module supplies launch preparation and holder reward reads/calls. It validates the server planner response again in the browser, including intent, native policy and the predicted token/vault. The planner server is read-only and uses a fixed operator configuration, never a client-selected RPC or artifact path.

Clanker uses launch-and-buy semantics, protocol salt mining, reserve acquisition, fee escrow and its dividend tracker. Bankr resolves native pad/curve terms, direct allocation, optional dev buy, native fee settings, and its reward distributor. Source references, exact ABI provenance and native-specific limitations accompany each implementation.

## Assets and valuation

The native public catalog supplies display candidates only. The frontend reads an added asset's actual decimals and validates a direct native settlement route on chain. Configured routes and routes of registered nested Fusion tokens are also available. Unsupported pairs return no route; in-kind funding remains available. Pool keys are never invented from index metadata. The common executor still validates the route and actual transfer behavior when preparing/executing.

`readSpotValuation` reads active V4 pool state at the same block as the vault snapshot. It uses exact rational route prices and includes shareholder strategy cash, excluding creator credit and fees not delivered yet. Values are settlement-token amounts per full share or for the whole backing. They are display marks, not executable quotes, a USD peg assertion, or the independent treasury oracle. Missing liquidity/routes remain unknown. The storage layout and source hashes are documented in `V4-SPOT-VALUATION.md`.

## Persistent user state and server state

Submitted transaction hashes are browser-local and scoped to chain, owning factory and account. Launch drafts use the configured deployment set and wallet scope so users can switch native venues without re-entering their baskets. Stored basket decimals/routes are re-read; authorization signatures are not persisted. Account switches unmount in-flight UI scopes and cannot apply their completion to another account. Receipt status is checked on reopening activity; full historical activity requires an indexer.

The Node server holds no signing key. Its routes read deployment configuration, proxy bounded read RPC, prepare native launches, search the native catalog and optionally publish signed metadata JSON. Deploy it as a Node application; a static HTML export cannot serve these endpoints. Provider caching, distributed rate limits and historical indexing belong in the deployment's infrastructure layer.

## Migration boundary

This code establishes a new Base system. It is not an upgrade to an existing Fusion deployment, an asset bridge, or an automatic migration of holders/backing. Existing balances must be migrated through a separately specified reconciliation and funding process. No existing-holder snapshot, exchange ratio, bridge transaction or production deployment is asserted by these packages.

Economic parity is limited by native launch rules: review the contract parity guide before choosing token supply, reserve fraction, pool allocation, revenue percentages and reference pools. There is no hidden fallback to the original native protocol when a chosen venue rejects the requested economics.

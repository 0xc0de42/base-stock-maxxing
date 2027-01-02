# Indexed basket history

Ponder indexes configured deposit factories from deployment. For each
authenticated creation, the receipt provides the seed deposit and earlier
vault and escrow events in that transaction. A seed contributes once.
Native registrations use a separate registry. The
[balance projections](INDEXER-BALANCES.md) cover share transfers,
collateral, cash, fees and claims. Historical prices require independent
observations at the relevant block.

## Settlements and volume

The [Fusion consumer](../../backend/src/indexing/contributions.ts)
classifies complete transactions in canonical order. It commits
`fusion_app.trade_contribution`, scheduled work and cursor movement
together. Each completed anchor records the accounting version and
counts. A rewind removes contributions beyond the common anchor.
A generation without the required accounting evidence needs replay.

For a registered child holder, match the later parent settlement by
transaction, factory, holder and direction. Count actual spend after
refunds for deposits and net proceeds after fees for redemptions.
A cash reinvestment and its child purchases are internal. Simulations
and reverted transactions supply no settlements.

The [volume query](../../backend/src/indexing/volume.ts) sums
`(headTime − 24 hours, headTime]` over all configured deposit factories
before filtering or pagination. It joins each contribution back to the
canonical event, settlement and checkpoint and checks counts against
the anchors. A missing range or a settlement timestamp beyond the head
makes volume unavailable. Covered inactivity yields a decimal zero.

| Field | Amount in USDC |
| --- | --- |
| `platformVolume24hUsdc` | Direct spend and proceeds only |
| Basket `volume24h` | Direct plus nested amounts |
| `extension.history.volume24h` | Separate direct, nested and internal amounts |

A parent purchase spending 100 USDC with a 40 USDC child fill contributes
100 to platform volume and 40 to the child's nested volume. Reinvesting
10 USDC through the child adds zero to platform volume.

## Valuation and returns

The [reader](INDEXER-RUNTIME.md#independent-chain-reader) records raw
observations even while the event index lags. Fusion
[processes pending samples](../../backend/src/indexing/valuation.ts)
one block at a time using immutable bindings and observations at that
hash. It merges the raw basket and optional exact backing fraction into
`fusion_app.valuation_mark` by scope, vault, block hash and method.
A partial observation cannot replace a complete fraction. Conflicting
complete evidence fails validation.

The [basket read](../../backend/src/indexing/baskets.ts) combines registry,
holdings, fees, volume and marks in a repeatable-read snapshot. Match a
mark to the canonical factory, vault, launch, height, hash and timestamp.
A complete sample at the current head can be shown before the background
writer commits it. Requests do not write valuation marks.

The [summary worker](../../backend/src/indexing/catalogSummary.ts) drains
pending valuations first. It uses the catalog pool to prepare up to 128 vaults
per transaction. Each row of `fusion_app.catalog_summary` replaces the previous
chart and return values for one scope and vault. The
[mark trigger](../../packages/indexer/db/017-catalog-summary.sql) invalidates
that row when a valuation input changes, including late historical imports.
Concurrent writers update the same key so a conflicting refresh must retry.

A read matches the generation, factory, launch block, seed shares, isolation
flag and exact head number, hash and timestamp. It binds the live observation
context at request time. A missing or invalid summary, or a complete live
price ahead of the stored sample, sends only that vault back through the
[canonical sample reader](../../backend/src/indexing/marks.ts). It reads
identity, block, time, supply and backing fraction, yielding every 500 marks.
Holdings, exposure and parents are validated when a mark is written.

The summary grants no execution rights. Live holdings, fees, volume, registry
checks and the final head check still run. The API ranks the combined inventory
before paging. Full chart points remain part of the existing response contract,
so the amount of data read still grows with the number of chart points.

- [Performance](../../backend/src/assets/basketPerformance.ts) uses USDC NAV
  per share. Keep exact fractions until decimal serialization. Missing or
  zero supply, incomplete valuation and a zero starting NAV cannot produce
  a return.
- For 1, 4, 12 and 24 hours and `extension.history.return7d`, use a
  baseline at or up to five minutes before the boundary. Report actual
  covered intervals and percentage-point changes.
- `sinceLaunch` requires the creation block, matching seed supply, no
  additional settlement in that vault on that block and a complete later
  endpoint. A missing launch mark leaves later windows independent.
- Process samples in height order. When a block clock repeats or moves
  backwards, discard preceding samples at or after the new timestamp.
  Expose complete NAV points in increasing time order. Never extend a
  chart backwards or reconstruct missing prices from receipts.

## Recovery and verification

For the first migration only, follow the [offline valuation handoff](VALUATION-IMPORT.md)
to reconcile observed marks against the inactive generation. A clean
installation skips import. For later recovery, restore matching PostgreSQL
and fork checkpoints, then verify canonical evidence before publishing.
Pruned state cannot supply missing historical observations.

Run `npm run test:indexer:db` with the [disposable PostgreSQL fixture](INDEXER-RUNTIME.md).
The [history tests](../../tests/integration/indexer-history.test.mts)
compare the bounded volume query to full replay and inspect registry and
volume plans with 2,000 and 20,000 expired trades. Run
`npm run test:indexer:replay` for pruned restart and balance reconciliation.
The populated staging restore remains a separate operator check.

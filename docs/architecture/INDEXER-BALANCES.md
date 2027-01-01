# Local vault balances and fees

Full local replay indexes approved deposit factories and their verified vaults. The [creation-only fixture](INDEXER-RUNTIME.md) still records two events per launch and has no balance coverage. Native launches have a separate registry.

## Reading balances

The [published columns](../../packages/indexer/db/projection-views.ts) under `chain_v1` describe the current committed local head. Use a repeatable-read transaction for the head, checkpoint and all dependent rows. Join on `scope_id`, `generation_id` and `stream_id` plus the relevant event, vault or escrow key. Check the expected deployment, exact block number and hash before using a result. A missing vault binding, required asset or checkpoint means the result is unavailable. Only complete history from launch proves a missing holder or recipient has zero balance. Historical observations require separate evidence.

Ponder 0.18.10 disables live-query triggers during rollback. The HTTP cache can retain results for a reverted table when the replacement block leaves that table untouched. A separate head check alone can therefore accompany stale balances. The [HTTP fixture queries](../../scripts/indexer/at-head.mts) join each projection to the scoped `stream_head` and include the target height and hash in every request. Fusion includes the target checkpoint hash in every log page and rechecks membership and coverage before committing.

- `vault_state` tracks total supply and closure. V5 cash includes proportional cash on mints rounded up, less cash on burns rounded down, plus accumulation fees, less reinvestment spend. The ratio uses pre-transfer supply and cash. V2 cash is null.
- `vault_asset` follows the verified constituent order from index zero. Only settlements change tracked collateral. An unsolicited transfer can increase the actual token balance while leaving tracked collateral unchanged. A direct USDC constituent has its own collateral entry. A child link requires a previously verified vault of the same V5 factory.
- `share_transfer` includes zero and self-transfers. `position` keeps zeroed holders, excludes the zero address and includes parent vaults holding child shares.
- For creator earnings sum `fee_charge.creator_fee`. For recipient debt read `fee_balance.outstanding` by escrow, recipient and currency. Recipient changes affect future credits. A single redirected claim can settle both protocol and creator credits when their recipients coincide. The claim destination receives the funds and the original recipient's debt decreases.

Ponder applies each verified raw event once in the same transaction as its projections. The block proof checks mint or burn, ordered credits, fee, settlement and closure within the same transaction per vault before checkpointing. V2 emits closure before its final redemption. V5 emits closure afterward and retains no accumulation on final exit. A failed proof prevents coverage from advancing. Ponder rewinds the projections with the raw logs on a replacement branch.

The block proof and the vault creation check read [blocks and receipts](../../packages/indexer/src/receipts.ts) from the local fork. A read that fails or finds nothing is repeated after 250 ms and again after 1 second. Each attempt keeps the 10-second timeout. Only the read is repeated, inside the same Ponder transaction, so no database work runs twice. A third failure stops Ponder with `RECEIPT_UNAVAILABLE`. A reply that arrives but contradicts the block is never requested again and fails the proof at once.

## Checking a disposable chain

After the [local setup](INDEXER-RUNTIME.md), run `npm run test:indexer:replay`. The [independent harness](../../scripts/indexer/balance-evidence.mts) pins state reads to one canonical hash and rechecks it after querying Ponder. It checks every holder discovered in share logs, the sum of positions, constituent order, collateral, cash, closure, charges, recipient changes, individual debts and total escrow debt. The pruned restart and clean rebuild record totals in `test-results/indexer-migration/replay.json`.

The [live replacement test](../../tests/integration/indexer-balances.test.mts) also evaluates fee splits with the compiled Solidity policy harness, exercises V2 in-kind fills, donations and a reverted transaction, and replaces a deposit with a redirected claim at the same height. These checks run on disposable Anvil and PostgreSQL instances with mock execution. They establish fixture parity only.

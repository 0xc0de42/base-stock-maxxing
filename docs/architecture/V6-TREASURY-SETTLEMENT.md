# Strategy cash after portfolio close

**V6 remains a [local demo](./VAULT-STRATEGIES-DEMO.md) on chain 31337.** Its
[allocator](../../contracts/contracts/vault/FusionFeeAllocator.sol) retains cash
without a beneficiary or payout path. No treasury address has been supplied.
No migration or public deployment is authorized.

## Proposed beneficiary for the next version

The launcher names **one fixed treasury per new portfolio** at creation. Disclose its
name and verified nonzero address before approval. Bind the address in signed
creation terms and immutable on-chain state before funding. Emit it with the
portfolio and allocator. Nobody, including the creator, operator or guardian,
can redirect funds or sweep balances.

After close the treasury receives residual strategy principal, gains and dust,
net of losses and verified costs. Strategy assets stay outside NAV, backing and
redemptions. No holder gains individual or snapshot claims through entry,
transfer, sale, nesting or final redemption. Each child has its own beneficiary.

## Settlement rules

1. **Close trading.** Preserve the [final fee split](../../contracts/contracts/vault/FusionStrategyVault.sol).
   Only the would-be basket fee shifts to creator escrow. Record credits,
   positions and liabilities atomically with the last share burn. Block
   new investments without waiting for the venue.
2. **Reserve and pay.** Reserve outstanding Avantis liabilities first. Move
   remaining accounted idle USDC, even below threshold, to a treasury payable.
   Exclude donations, escrow and unverified receipts. Reserved funds and payables
   cannot fund operations. After close, anyone may trigger payment of the recorded
   amount to the fixed treasury. Debit once and verify exact USDC changes on both
   sides. Failure reverts and leaves the amount owed indefinitely.
3. **Reconcile returns.** Allow authorized partial and full Avantis unwinds to
   the allocator even while paused or after close. Compare proceeds with released cost.
   Count each finalized unwind once against measured USDC received. Apply the
   same reserve and payout rules to late proceeds and released reserves.
4. **Resolve exceptions.** After the disclosed route deadline, independent
   review records the amount and evidence. Recognize only proven losses. Mark
   inconclusive cases **terminal unresolved**, retaining the record for late
   recovery. Settlement remains incomplete while any position or liability is
   outstanding.

## Fork reconciliation

The USDC-only [fork run](../../tests/fork/strategy-acceptance.mts) at Base pin
68,001,374 records Avantis fee credits, invested cost, realized gain or loss
and idle cash at close in the local `report.json` (`checks.isolation.closed`).
Earlier runs that included the removed bridge routes are superseded. V6 pays
out zero strategy cash.

## Release gates

Release requires approved economics, treasury identity and disclosures, independent
review of a versioned contract, verified custody and return paths, and agreed cost
limits and loss procedures for each route.

### Required acceptance tests

- Reject missing or substituted beneficiaries, early payouts and redirection.
  Verify late entry, transfers, nesting, creator rotation and final exit confer no rights.
- Reconcile the Avantis route in raw units. Fee credits plus verified receipts must
  equal investments, paid costs, payouts and remaining accounted cash combined. Count embedded fees once. Test gains, losses, dust, donations, paused
  unwinds, failed payouts, protected reserves and isolation from escrow and other portfolios.
- Exercise partial, duplicate, unrelated and late unwinds, including recovery after
  terminal review. Verify no double payment or premature completion.

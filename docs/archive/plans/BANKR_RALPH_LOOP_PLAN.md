> Archived historical record; commands and local evidence paths describe that
> session, not current entrypoints. See [documentation](../../README.md) and
> [open work](../../OPEN-WORK.md). Raw test-results links may be unavailable.

# Ralph Wiggum loop for portfolio creation, Quick Buy and redemption

Use this runbook to implement the [portfolio product fix plan](BANKR_PRODUCT_FIX_PLAN.md). Work one failing acceptance case at a time. The first iteration captures TST and the direct-trading baseline. The final iteration replays the user flows on the existing app on port 3000.

The user selected deposit-index vault shares for new portfolios after the native allocation conflict was verified. Implement creation and proportional Quick Buy through that architecture, supporting both Clanker and Bankr basket assets. Native launch cases below serve as legacy regression coverage. Successful new-portfolio acceptance requires capped index creation with full creator ownership and a mixed-basket buy/redeem round trip. Re-run the gas comparison on index operations before judging the selected architecture.

## What success looks like

- A creator signs for at most 850 USDC in total, including basket acquisition and launch costs, receives all the initial redeemable backing, and sees the network fee separately in ETH.
- A second wallet taps a 100-USDC Quick Buy on that vault's row. Its USDC funds the basket, it receives proportional shares, and the creator retains the same entitlement to the original assets within contract rounding. The first buy works while the creator holds every initial share. The buyer can later redeem into USDC.
- Buying and redeeming through the vault should cost roughly what it takes to trade the same underlying assets directly. Target a measurable gas saving on multi-asset baskets. The receipt comparison below determines whether that saving exists.
- TST displays its published image after reload. GMONKEY shows why it is unavailable at the original pin. The selected index supports constituents from both venues; native operations retain separate regression coverage.

## The iteration loop

1. Read this file, the product plan, the working diff and the last run entry. Pick the first unfinished case whose prerequisites are available. Write down its expected wallet, contract or screen result.
2. Reproduce the failure on the current revision. Record the command, fixture and observed result. If it already passes, collect the required evidence and move on.
3. Make the smallest change that satisfies the case through its normal entry point. Run the focused check, then replay the failing case with the same inputs. For a transaction, reconcile the receipt and wallet/vault balances. For a UI change, exercise the actual screen.
4. Append an entry to `test-results/portfolio-fixes/<run-id>/iterations.md`. Record case, revision and working diff identity, pin/hash, command, expected and observed results, evidence paths, status and next action. Leave a failing case open. On resumption, start from that entry.
5. Retry a failure when there is a new diagnosis or fix to test. If it reproduces unchanged and all in-scope remedies are exhausted, record the precise dependency or design conflict and continue independent cases. Stop with the outstanding evidence when nothing else can advance. Finish successfully only when the completion checks pass on the same candidate.

## Ordered cases

| Case | Work for the loop | Evidence required to close |
| --- | --- | --- |
| 1. Preserve and reproduce | Identify the frontend and fork behind port 3000. Record both factories, the fork pin/hash, TST's creation receipt and metadata, the missing image, and GMONKEY's address and code at the pin. Capture the existing Clanker spend and ownership failure. Prepare isolated chain state for trades and snapshot restores. | TST remains readable on its original fork. Record its 850 outstanding shares, roughly three creator shares and actual spend. Capture direct buy/sell baselines for the benchmark fixtures. |
| 2. Restore portfolio images | Carry verified portfolio metadata through the registered market model into the H0 table and ticker. Cover both venues, HTTPS/IPFS, failure fallback and identity collisions. | Desktop and mobile screenshots after reload, successful image responses and rendered pixels for TST and a Bankr portfolio. A gateway failure leaves the rows usable. |
| 3. Check constituent availability | Verify GMONKEY on the original pin and a separate later fixture. Check the selected address at selection, review and submission. Exercise an RPC failure and recovery. | Block hashes, code reads and picker replay distinguish confirmed absence from a retryable read failure. Supported mixed baskets progress on each venue. |
| 4. Enforce creation economics | Run the same cap and ownership assertions on both venues with the deposit index as control. Trace who receives redeemable shares and who pays for reserve inventory. Fix the issuance or launch design where needed. Preserve existing vaults when introducing new deployments. | The selected deposit-index 850-USDC mixed-basket case succeeds with all initial redeemable backing belonging to the creator. A forced cap failure rolls back registration and custody. Record backing acquired, actual wallet debit, refund, launch charges and deployment gas separately. |
| 5. Buy and redeem | Connect the registered vault row to proportional issuance. Enforce the signed budget and minimum shares. Test first and repeated buys, failed minimums, refund handling, redemption and the UI balance refresh. | A second wallet completes the 100-USDC index row flow and redeems a mixed Clanker/Bankr basket; legacy venue operations remain separately covered. Show increases in backing and outstanding shares on buy, actual assets or USDC returned on redemption, and the remaining holder's entitlement. |
| 6. Compare and optimize gas | Run the paired benchmark below. For each outlier, use the transaction traces to identify the costly calls. Change one cause and replay the same pair and accounting assertions. | Per-case receipt totals, direct/vault ratios, fee differences, net proceeds and an explicit gas result for each direction. |
| 7. Replay the candidate | Run root validation, the two-venue matrix and browser acceptance. Update old Quick Buy assertions that expect a secondary swap to verify the agreed vault issuance behavior. Retain coverage for independently supported trading paths. | All 56 native and ten mixed cases accounted for and passing, deposit-index control passing, fresh TST/GMONKEY browser evidence and benchmark results tied to this candidate. |

If the historical TST parameters exceed the cap, keep that reproduction as an expected rejection. A separately identified viable fixture can exercise buy and redeem while the creation fix is in progress. After the architecture decision, closing case 4 requires successful capped index creation with supported constituents from both sources. Historical native allocation failures remain documented and are not reclassified as passing.

## Gas and cost benchmark

**Working tolerance.** Target parity or better. Use **up to 15% more execution gas** than direct trading as the initial definition of comparable for Quick Buy and redemption. This is a proposed engineering budget for vault accounting, not a measured result. Apply it independently to each representative multi-asset basket, direction, venue and allowance state. A ratio above 1.15 keeps the performance case open. A ratio below 1.00 demonstrates an execution-gas saving for that case. Report one-asset results as a control for fixed overhead. Measure one-time vault creation separately against direct acquisition and disclose its deployment premium.

1. **Select fixtures before optimizing.** Pin a real Base snapshot, router and pool addresses, basket quantities in raw token units, and pricing assumptions. Include a single-asset control, a two-asset unequal-weight mixed basket and a larger supported basket. Exercise different decimals and route types. Use the same budgets on both venues, including the 100-USDC buy and a larger supported amount.
2. **Pair equivalent operations.** For a buy, compare vault acquisition with a wallet buying the same collateral quantities directly. For a redemption into USDC, compare selling the exact redeemable basket quantities directly. Start each arm from the same pool state, block conditions and allowance profile using isolated snapshots. Use executable routes with matching pools, fee tiers and bounds. Account for any cash component at face value. Separately compare a fixed USDC budget when it yields different backing or proceeds.
3. **Use a fair direct baseline.** Execute the normal wallet/router path for that basket. Record its transaction count and approvals. When an existing router can batch equivalent direct trades, measure that path too and use the cheaper executable direct route for the tolerance check. Run first use with required approvals and repeat use with existing allowances on both sides. Account for every approval and execution receipt once.
4. **Compute and report.** Sum receipt gas units per operation. Gas ratio equals vault gas divided by direct gas. Gas saved is direct gas minus vault gas. Also record user-paid ETH fees, including Base data fees when available, wallet USDC debit after refunds, basket received, fees, price impact and net redemption proceeds. State gas price and ETH/USDC valuation for conversions. If the fork lacks a fee component, label any estimate and limit the savings claim to what the receipts establish.
5. **Check what the user paid.** For matched backing, compare USDC spent plus network fees on entry and net USDC received after network fees on exit. Compare controlled-price buy/redeem loss with the direct round trip. Show the creation premium separately from recurring buyer costs. Report execution-gas savings and all-in savings independently. Investigate any unexplained difference before closing the case, even when the gas ratio passes.

For every benchmark row save the venue, basket, operation, allowance state, block hash, route, raw amounts, transaction hashes, summed gas on both paths, ratio and net cost difference. Link the raw receipts. An unavailable direct route leaves that comparison unverified.

## Validation and handoff

Run focused checks first. From the repository root, the existing entry points include:

```sh
npm --prefix contracts test
npm --prefix frontend run typecheck
npm --prefix frontend test
npm run validate
npm run qa:fork -- --dual ALL
```

Use the [fork matrix setup](../../../README.md) for its funded wallets and history fixtures. Direct all snapshot restores, time changes and replay transactions to disposable chain state. For frontend changes restart the existing instance on **port 3000** in place. Preserve its original fork and deployment configuration and verify TST there after restart. Configure any fixture-dependent browser replay to reuse that frontend sequentially and restore its configuration afterward.

The final run entry links the validation log, all matrix results, browser evidence, and the buy/sell comparison table. State which baskets actually saved gas, by how much, and whether buyers or redeemers saved money after fees. Record any missing measurement or unmet tolerance as open.

## Scoped completion — iteration 12

The nine remaining applicable legacy gaps now pass on isolated fixtures: Bankr M1/I1/I2/I3/X1/X2/X3 and both M3 history cases. [Current handoff](../../../test-results/portfolio-fixes/20261210-preserve-reproduce/case12-handoff.json) and [matrix accounting](../../../test-results/portfolio-fixes/20261210-preserve-reproduce/case11-matrix-accounting.md) distinguish 9 case12, 20 case11, 4 case9 and 17 historical-only passes across 50 applicable legacy IDs. Sixteen native-wizard IDs are superseded by selected-index creation acceptance, not marked passing. No full 66-pass claim is made.

Latest frontend suite passes (166 passed, 1 skipped), typecheck passes, and all 121 runtime app/source files match. Original 3000/8545 configuration, TST receipt and outstanding supply are preserved and the original browser smoke passes. The disposable fork was restored and stopped. Authentic TST image recovery and the gas target remain open; later GMONKEY is a verified unsupported WETH-quoted route, not a successful creation flow.

# Fork regression scenarios

Run 28 Clanker scenarios across nine hot paths and five mixed-basket scenarios on a disposable Base fork. Start with the regression that prompted this work. A disconnected user clicks Quick Buy once, connects, approves and buys. The same table stays on screen and reflects the confirmed trade. A passing run should explain any discrepancy using the wallet request, transaction receipt and state at the block the table displays.

## Prepare the run

1. Use Node 22–24, Anvil and a temporary checkout of the revision under test. Run `npm run setup` there. Follow the [fork setup and deployment instructions](../DEVELOPMENT.md#local-base-fork). Pin upstream Base block 68,001,374 and use chain ID 31337 locally. Keep the upstream credential in the ignored environment file. Record the upstream block hash and the seeded local head hash separately.
2. Give the QA frontend and Anvil their own loopback ports. Either clone a known seeded local head with its matching manifest, or deploy fresh on the pinned fork and seed the fixtures below. In the QA checkout, verify the manifest with `node --import ./scripts/register.mjs scripts/contracts/deploy-local.cts --verify` using `RPC_URL` set to the QA fork. Include the USDT and Quick Buy routers. Set the QA frontend’s `RPC_URL` to the same fork. Check the manifest and `localWalletRpc` returned by its `/api/config`. Compare a common local deployment block hash through the app and wallet RPCs before enabling writes.
3. Fund distinct creator, trader and holder accounts with gas and the tokens their scenarios spend. Seed a liquid registered market, a routed multi-asset basket, a nested pair, and a taxed market with enabled dividends and nonzero strategy weights. For treasury success, seed a liquid canonical V3 reference for the relevant pair, build its observation history and verify the executable trade fits its cap. The [treasury evidence](../archive/milestones/MILESTONE-8-FORK-EVIDENCE.md) describes working and failing fixtures.
4. Snapshot each fixture after setup. Restore it before independent cases, reset browser storage and reconnect the intended account. Keep both legs of a round trip in one case. Control mining and time only on the disposable node. Give recovery cases a fresh browser context but retain that context across the reload under test.
5. Capture wallet RPC method, account, chain, nonce, destination and submitted hash through the injected provider. Read balances, allowances, pool state and logs through a separate read-only connection to the same node. Decode logs by emitting address and pool ID. Keep raw integer amounts and token decimals. Capture the UI state and its snapshot block alongside the receipt. For blocked actions, check both the wallet request count and the chain.

## Existing commands and coverage to add

From the QA checkout root, run `npm run validate` for the contract, frontend, local chain and build baseline. For a focused first pass, `npm --prefix frontend run test:integration` runs the frontend integration test files, including market-stat and recursive-backing fixtures. Browser actions require separate runs.

| Area | Existing starting point | Work for the scenario run |
| --- | --- | --- |
| Wallet, trading, table | [Quick Buy browser driver](../../tests/browser/original-quick-buy.browser.mts), [wallet driver](../../tests/browser/original-wallet.browser.mts), [market stat tests](../../tests/unit/frontend/live-market-stats.test.mts) | Add loader/remount observation, exact 100 USDC cases, wallet changes between signatures and independent row reconciliation. |
| Launch, issuance, nesting | [Current launch regression tests](../../tests/unit/frontend/live-original-launch.test.mts), [USDT browser driver](../../tests/browser/original-usdt.browser.mts), [nested valuation tests](../../tests/unit/frontend/live-registered-backing.test.mts) | Replay with real registered vaults and add the failed-launch, price-limit and nested redemption checks. |
| Revenue and treasury | [Fork evidence and fixture parameters](../archive/milestones/MILESTONE-8-FORK-EVIDENCE.md), [contract execution tests](../../contracts/test/execution.js) | Recreate verified fixtures and collect fresh claim, strategy and boundary evidence on the revision under test. |
| Recovery | [Quick Buy alert browser driver](../../tests/browser/quick-buy-alerts.browser.mts) | Add controllable mining, same-nonce replacements and selective receipt-read failures. Persist browser traces across reloads. |

For the existing Quick Buy browser pass, set `FRONTEND_URL` to the QA frontend and `TEST_MARKET_TOKEN` to its seeded liquid market, then run `node --import ./scripts/register.mjs tests/browser/original-quick-buy.browser.mts`. Its account 2 needs at least 40 USDC for four 10 USDC buys and the fixture must support its other named routes. Seed at least 200 USDC separately for T1. For the USDT driver, follow the [fixture and environment instructions](../archive/milestones/MILESTONE-6-USDT.md). Treat these commands as baseline coverage. Implement or drive the remaining checks below before marking their IDs passed.

## Scenario matrix

Run W1, T1 and M1 first. They can share one instrumented browser trace if each assertion has its own result. Then cover alternate wallet, trade and data paths, followed by vault lifecycle, fee distribution, treasury and recovery. Use separate fixture snapshots wherever one case changes another case’s starting conditions.

| ID | Wallet and network | Pass condition |
| --- | --- | --- |
| W1 | With the table loaded, wallet disconnected and allowance zero, click Quick Buy once and accept connection, approval and swap. | One connect prompt, one approval and one swap. Table stays mounted with scroll position intact, the full-page loader never reappears, and the buy completes without a second click. |
| W2 | Point the wallet at a second node with ID 31337 but a different hash at the checked local deployment block. Click Buy. | UI identifies a fork mismatch before any approval or swap request. Correct the wallet RPC and retry successfully. |
| W3 | Pause after approval is mined. Switch account before the swap, then repeat from a clean snapshot with a network switch. | Both variants stop the original buy, retain its approval hash and issue zero swap requests on either account or network. |

| ID | Trading | Pass condition |
| --- | --- | --- |
| T1 | Start with zero router allowance and buy LGTEST twice for 100 USDC each on the same pool. If recreating the fixture, record the replacement token and pool. | Each click yields an exact approval followed by one successful swap. USDC falls by 100 per buy, allowance returns to zero each time and token gains match the receipts. For each buy, record the quote block, expected output, signed minimum and actual output in raw units. Require one router fill for this buyer and token, exactly 100 USDC spent, and a received balance delta equal to the fill and at least the signed minimum. Quote the second buy after the first receipt. |
| T2 | Preapprove a finite amount above the buy amount. Record the allowance, then Quick Buy. | Only the swap requires a signature. Remaining allowance equals starting allowance less the actual spend and the beneficiary receives at least the reviewed minimum. |
| T3 | On market detail, buy shares and sell a measured portion. | Reconcile each wallet delta with the corresponding transfers and reviewed limits, including fees and decimal rounding. Vault outstanding shares, inventory and collateral stay constant across these secondary trades. |

| ID | Market table and holdings | Pass condition |
| --- | --- | --- |
| M1 | Buy a visible registered token with the table open. Read the row and holdings after confirmation without reloading. | Within 60 seconds of confirmation, the visible table snapshot reaches or passes the receipt block. At its displayed block, holdings equal wallet balance, spot equals pool price, supply value equals supply × spot, and volume equals the sum of absolute token amounts swapped in the window × spot, within display rounding. Use the shorter of deployment history and 24 hours. |
| M2 | Supply a catalog fixture with the correct candidate address and logo but deliberately false price, volume and supply value. | Asset remains discoverable by address with its metadata. Every displayed market number agrees with an independent fork read or displays unavailable where that read cannot produce a value. |
| M3 | Start with a known traded pool. Fail its log-history query while spot reads succeed, then restore reads. Repeat with a genuine empty swap window. | During the outage, volume shows unavailable and spot remains valid. To pass, within 60 seconds of restoration the populated row must recover its positive volume and match an independent fork log sum at the displayed block. A successful empty-window query must render zero. Capture all three states. If reference history cannot be obtained, mark the case blocked. |

| ID | Launch | Pass condition |
| --- | --- | --- |
| L1 | Launch in kind with two funded constituents and a nonzero creator allocation. | One factory launch event identifies the registered vault, token and pool. Recorded and actual collateral cover the reviewed amounts, creator shares match the event, and inventory plus outstanding equals fixed supply. |
| L2 | Fund a multi-asset launch in USDC, including at least one routed constituent. | Decode the reviewed routes and ceiling. Net spend fits the limit including launch funding, all constituents reach the vault and the correct new market appears once. Account for native gas and fees separately. |
| L3 | Mine the required approval, then invalidate the funded simulation before launch confirmation, for example by consuming the approved wallet’s balance. | Preparation reports the failure. Approval remains visible. No launch request, registry entry, launch event or new market appears. |
| L4 | Configure a multi-asset portfolio with USDC basket funding, supply, fees and vault-revenue settings. | The launch page shows the selected assets, amounts, USDC budgets, supply, fees and revenue split together in one flat configuration summary. The launch action performs preparation and simulation internally, requests only the required approvals and launch transaction, and the registered launch matches the displayed configuration. |

| ID | Issuance and redemption | Pass condition |
| --- | --- | --- |
| I1 | Mint a measured quantity in kind and redeem exactly those shares. Record each preview before acting. | Inventory and outstanding move oppositely and return to baseline. Wallet and vault constituent deltas match each rounded preview, including any raw-unit dust retained by the vault. |
| I2 | From a funded noncreator wallet, deposit USDT for exact shares, then redeem those shares to USDT. | Each execution settles atomically. Net USDT spend stays under the cap and proceeds meet the minimum. Share and collateral deltas match funded simulations. Confirm both approvals separately where required. |
| I3 | Move the pool beyond the reviewed spend cap or minimum output between preparation and submission. | Exercise one applicable slippage bound and record the signed limit. Fresh simulation blocks submission or the mined transaction reverts. Compare wallet, router and vault balances just before and after the attempted execution. Earlier approvals, the price-moving trade and gas have separate effects. |

| ID | Nested portfolios | Pass condition |
| --- | --- | --- |
| N1 | Launch child A and parent B, funding B with a known quantity of A shares. | B’s asset list contains A’s token. B’s recorded amount and actual share balance agree, and the detail view shows the correct position. |
| N2 | Select recursive backing for B. Increase A’s recorded backing per outstanding share while holding A’s pool price and B’s A position fixed. | B’s value change equals the change in its proportional claim on A, with integer rounding. Record both snapshot blocks, unchanged share quantity and the valuation basis. |
| N3 | Redeem B in kind to a wallet with known A balance. | The wallet receives the previewed A shares. B’s A collateral falls by that amount. A’s underlying collateral and outstanding supply stay constant. |

| ID | Revenue and rewards | Pass condition |
| --- | --- | --- |
| R1 | Trade a taxed portfolio with a qualifying holder, record escrow debt, then collect vault revenue and sync the allocation. | Escrow debt clears. The vault receives the amount owed. Creator credit, accumulation cash and retirement cash reconcile to the net collection under the configured split and rounding. |
| R2 | Claim from an eligible holder whose tracker shows a positive amount and whose receiver is that wallet. | A successful receipt pays the beneficiary the recorded claimable amount, and the tracker and refreshed UI both show zero. |
| R3 | Attempt the same claim again with no intervening accrual. | The UI prevents another signature. Wallet request count, beneficiary balance and payout log count stay unchanged. |

| ID | Treasury strategies | Pass condition |
| --- | --- | --- |
| S1 | With funded accumulation cash, mature oracle history and a route inside its caps, execute an accumulation. | Record bounds, actual spend and amounts acquired. Cash decreases by spend, basket collateral increases by acquired amounts and the last-execution timestamp matches the receipt block. |
| S2 | Execute a funded retirement. Using its mined timestamp as zero, simulate a second otherwise executable retirement at +1,799 and +1,800 seconds. | First execution moves acquired shares to inventory, reduces outstanding and debits retirement cash. Repeat simulation fails at +1,799 and succeeds at +1,800. Keep sufficient cash and reference liquidity for both attempts. |
| S3 | Prepare one strategy with a missing reference pool and another with a valid reference but an executable price outside its cap. | Capture the distinct rejection for each. Neither attempt prompts for execution or changes strategy cash, collateral or inventory. |

| ID | Transaction recovery | Pass condition |
| --- | --- | --- |
| X1 | Pause automining, submit a swap with an existing allowance, reload after broadcast, then mine it. | Activity recovers the original hash, transitions to confirmed once and refreshes the balance from the receipt block or later. Exactly one swap executes. |
| X2 | Replace a pending swap with the same nonce and higher fee. Test equivalent calldata, target and value, then separately test a cancellation. | Equivalent replacement is credited once. Cancellation yields zero fills and a cancelled activity. Each case retains original and replacement hashes and reconciles against the mined receipt. |
| X3 | Allow broadcast, interrupt receipt reads, and click Buy again while the outcome is unknown. Restore reads after mining. | Pending or unknown state preserves the hash and prevents duplicate submission. Within 60 seconds of receipt reads returning a mined result, the visible UI resolves the original transaction and holdings agree with the chain. |

## Populated venue demo

Run the demo on its own pinned Anvil fork. The regression cases still start from their specified snapshots. The demo models three years of venue use by advancing the local block clock between actual launches. Dates after the Base pin describe simulated local history. For a mainnet comparison, use an inherited constituent and compare its pool, price or logs at the same upstream block **and hash**. Use the fork’s registry, receipts and balances for every locally created market.

1. Follow the [fork setup](../DEVELOPMENT.md#local-base-fork), deploy and verify the manifest including the Quick Buy router, and start the matching frontend. Give unlocked Anvil account 2 (creator) and account 3 (trader) ETH for gas and USDC using the [funding helper](../DEVELOPMENT.md#development-wallet-and-token-funding). For 96 historical launches, budget 990 USDC for the creator and 290 USDC for the trader. Allow up to 10.103 USDC for creation and 1–5 USDC for the buy per additional live slot. Use both wallets exclusively for the bot. For a reusable venue, start Anvil with a dedicated `--dump-state /absolute/path/demo-state.json --state-interval 45` and retain the matching journal. Add `--preserve-historical-states` when the restored venue needs historical contract calls as well as blocks, logs and current balances.
2. Preview the exact sequence with `npm run demo:populate`. By default, 96 registered portfolios rotate five pinned Clanker constituents across six weighting profiles. The last 24 historical launches fall in the final twelve simulated hours. Each launch acquires its basket with USDC, purchases the reserve and receives its own vault and share token. The trader then makes a real Quick Buy. Repeated activity therefore produces independently readable pool logs and wallet holdings.
3. Run the command below from the repository root. Set the two loopback origins to the demo instances. Supply a finalized metadata JSON URI, optionally containing `{symbol}`. Keep the absolute state directory with the matching Anvil state. For a smoke run use a separate directory and add `--history 2 --live-count 1`. Use `--live-count 0` for history alone.
4. After seeding, the bot starts one new launch roughly every 60 seconds of wall time. Each slot completes before the next begins. Ctrl-C allows the current slot to finish. Reuse the same inputs and journal to resume. The live count is cumulative across restarts.
5. Open Discover and inspect an old portfolio, a recent portfolio and the next live arrival. Match registry addresses and receipt blocks to the journal. Check the recent trade’s positive 24-hour volume, compare holdings for account 3, and verify an older market with an empty window shows zero. Record elapsed time for each refresh. The 60-second M1/X3 limits are initial QA budgets based on the existing browser check. Capture actual timings for tuning.

```bash
export FRONTEND_URL=http://127.0.0.1:3000
export RPC_URL=http://127.0.0.1:8545
npm run demo:populate -- --run --state "$PWD/../fusion-demo-state" \
  --metadata-uri "$DEMO_METADATA_URI"
```

The [TypeScript scenario](../../frontend/src/fusion/live/demoPopulation.ts) supplies typed form, funding, timing and trade inputs that the frontend can reuse. The [execution module](../../frontend/src/fusion/live/demoExecution.ts) takes typed creator and trader wallet backends and returns a verified fill. The [bot](../../scripts/demo/populate-demo.ts) supplies the Anvil clock, signers, scheduling and files. Each finished slot records the token, vault, receipt hashes, raw spend and received quantity, and final block identity. A progress log records approvals, quoted output and the signed minimum. A reservation without a finished record stops replay. Inspect the two wallets and their receipts from the reserved block before retrying. If an unfinished slot already sent a launch or swap, restore a matching fork and journal checkpoint before that slot.

## Replaying the fork cases

Implement each case in a fresh context with its ID, fixture, pass condition and evidence directory. Run the case, use its first failing assertion to correct the driver or application, then restore the fixture and repeat. After the individual cases pass, replay them against the same frontend sources.

Use the QA checkout and an exclusive disposable fork. Export `FRONTEND_URL`, `RPC_URL` and `TEST_MARKET_TOKEN` for that instance. Set the token to the registered LGTEST address or its funded replacement. For M3, `TEST_TRADED_MARKET` and `TEST_EMPTY_MARKET` select registered pools with a recent swap and an empty 24-hour window. The demo journal identifies both by address and block. For W3, set `ALTERNATE_WALLET_RPC_URL` to a separate loopback Anvil running a different chain ID. W2 creates its own same-ID mismatch.

Run `npm run qa:fork -- W1 T1 M1` for the first regression group. Pass individual IDs to repeat a failure, or `ALL` for the 28 native cases. Run `npm run qa:fork -- MX1 MX2 MX3 MX4 MX5` for the mixed-basket cases. The runner snapshots the fixture before each case, restores it afterward and writes a summary plus a directory per ID under `test-results/`. Set `QA_EVIDENCE_DIR` to choose another parent directory. Each invocation creates a fresh run directory.

## Evidence and completion

Keep regression artifacts under a run-specific QA evidence directory, alongside a summary listing every ID and its status. Maintain one result per ID with the fixture head, app revision, account, action, expected and actual outcome, transaction hashes, receipt status and block, before/after values, and browser trace or screenshot. For a refused action record the last successful step and the observed count of signing requests. For a missing receipt record the nonce and query the independent RPC before retrying.

The run passes when all 27 IDs and their listed variants have evidence on the same app revision. Mark missing fixtures or unavailable history as blocked. Record a failed assertion with its first differing value, restore the fixture, and rerun the affected cases after a fix. Publish a result count and the outstanding IDs so a green baseline command cannot conceal an untested path.

### Verified run on December 9, 2026

All 27 IDs and their listed variants passed on the pinned fork. The [run summary](../../test-results/fork-integration/SUMMARY.md) links each outcome to its receipts and browser evidence in the local QA artifacts. The [upstream comparison](../../test-results/fork-integration/upstream-comparison.json) matched TEST’s supply, decimals, registered V4 pool, pool price and active liquidity between Base and a fresh fork at the pinned block hash.

The run found and verified fixes for the wallet fork mismatch message, same-block recovery of unavailable volume, missing launch ages, nested valuation, transaction activity after replacements or receipt outages, and overlapping Discover reads. The bot checks both RPC heads before signing and corrects the block clock when a restored Anvil would mine behind its saved head.

The [reloadable demo and restart instructions](../../test-results/populated-venue/README.md) cover 96 historical launches, two live launches 60.005 seconds apart and 98 purchases totaling 291 USDC. A cold restore reproduced all 196 launch and purchase receipts and all 98 trader balances. In a connected Discover page, the final portfolio appeared 20.71 seconds after the new checkpoint became visible. Its price, supply value, positive 24-hour volume and wallet holdings matched the fork. A 1,034-day-old portfolio showed zero 24-hour volume. [Browser evidence](../../test-results/populated-venue/browser-live/browser-read.json)

With 102 registered markets, a visitor opening Discover saw the latest portfolio in 16.35 seconds. On a separate copy of that head, the bot minted and traded another portfolio while Discover stayed open. The 103rd market appeared 19.50 seconds after its launch receipt. Its metrics matched independent reads 26.63 seconds after the swap receipt, and account 3’s displayed holding matched its token balance. [Visitor check](../../test-results/populated-venue/browser-public/browser-read.json) · [Concurrent mint and purchase](../../test-results/populated-venue/concurrent-live/browser-read.json)

### Selected deposit-index demo

When `/api/config` includes `indexDeployment`, `demo:populate` uses the same
`IndexClient` create/deposit flows as the selected application. The native path
remains available when no index deployment is configured. No published metadata
is needed for index demos: identities use inline JSON with their real names and
symbols. The original five-asset, six-weight-profile scenario and three-year
local-clock schedule are retained; these dates are simulated fork history.

```bash
FRONTEND_URL=http://127.0.0.1:3000 RPC_URL=http://127.0.0.1:8545 \
  npm --prefix frontend run demo:populate -- --run --history 96 --live-count 2 \
  --state /absolute/path/index-demo-journal
```

This finite run creates 96 historical and two live portfolios (live slots start
at least 60 seconds apart). Creation caps are 10 USDC each; later trader deposits
have 1–5 USDC caps. The 98-slot ceilings are 980 USDC for account 2 and 291 USDC
for account 3, plus ETH gas. Actual spending is lower because exact-output funding
refunds unused USDC. Fund these local wallets before running. Keep them exclusive
to the scenario. The script verifies the pinned fork, application block hash,
constituent routes, receipt identity, wallet spending, shares and collateral.

Keep the journal with the fork state. Completed slots are checked and skipped on
rerun. Confirmed transaction hashes from interrupted slots are recovered before
proceeding; an interruption without a recorded hash stops for inspection rather
than risking a duplicate. Do not delete such a reservation without checking the
wallet transaction and factory event history. Back up the fork before population;
never revert a populated fork while retaining its completed journal. A `runner.lock`
prevents concurrent writers. After a forced kill the next run recovers it once the
kernel shows that its owner is gone. If it refuses instead, follow
[Stopping a run, and its locks](../architecture/FORK-RUNTIME.md#stopping-a-run-and-its-locks).

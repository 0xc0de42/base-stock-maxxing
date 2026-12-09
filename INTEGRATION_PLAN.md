# Base fork integration plan

Run 27 scenarios across nine hot paths on a disposable Base fork. Start with the regression that prompted this work. A disconnected user clicks Quick Buy once, connects, approves and buys. The same table stays on screen and reflects the confirmed trade. A passing run should explain any discrepancy using the wallet request, transaction receipt and state at the block the table displays.

## Prepare the run

1. Use Node 22–24, Anvil and a temporary checkout of the revision under test. Run `npm run setup` there. Follow the [fork setup and deployment instructions](README.md#local-base-fork). Pin upstream Base block 68,001,374 and use chain ID 31337 locally. Keep the upstream credential in the ignored environment file. Record the upstream block hash and the seeded local head hash separately.
2. Give the QA frontend and Anvil their own loopback ports. Either clone a known seeded local head with its matching manifest, or deploy fresh on the pinned fork and seed the fixtures below. In the QA checkout, verify the manifest with `node contracts/scripts/deploy-local.cjs --verify` using `LOCAL_BASE_RPC_URL` set to the QA fork. Include the USDT and Quick Buy routers. Set the QA frontend’s `BASE_RPC_URL` to the same fork. Check the manifest and `localWalletRpc` returned by its `/api/config`. Compare a common local deployment block hash through the app and wallet RPCs before enabling writes.
3. Fund distinct creator, trader and holder accounts with gas and the tokens their scenarios spend. Seed a liquid registered market, a routed multi-asset basket, a nested pair, and a taxed market with enabled dividends and nonzero strategy weights. For treasury success, seed a liquid canonical V3 reference for the relevant pair, build its observation history and verify the executable trade fits its cap. The [treasury evidence](frontend/docs/MILESTONE-8-FORK-EVIDENCE.md) describes working and failing fixtures.
4. Snapshot each fixture after setup. Restore it before independent cases, reset browser storage and reconnect the intended account. Keep both legs of a round trip in one case. Control mining and time only on the disposable node. Give recovery cases a fresh browser context but retain that context across the reload under test.
5. Capture wallet RPC method, account, chain, nonce, destination and submitted hash through the injected provider. Read balances, allowances, pool state and logs through a separate read-only connection to the same node. Decode logs by emitting address and pool ID. Keep raw integer amounts and token decimals. Capture the UI state and its snapshot block alongside the receipt. For blocked actions, check both the wallet request count and the chain.

## Existing commands and coverage to add

From the QA checkout root, run `npm run validate` for the contract, frontend, local chain and build baseline. For a focused first pass, `npm --prefix frontend run test:integration` runs the frontend integration test files, including market-stat and recursive-backing fixtures. Browser actions require separate runs.

| Area | Existing starting point | Work for the scenario run |
| --- | --- | --- |
| Wallet, trading, table | [Quick Buy browser driver](frontend/scripts/original-quick-buy.browser.mjs), [wallet driver](frontend/scripts/original-wallet.browser.mjs), [market stat tests](frontend/scripts/live-market-stats.test.mjs) | Add loader/remount observation, exact 100 USDC cases, wallet changes between signatures and independent row reconciliation. |
| Launch, issuance, nesting | [Launch funding driver](frontend/scripts/original-launch-funding.browser.mjs), [USDT browser driver](frontend/scripts/original-usdt.browser.mjs), [nested valuation tests](frontend/scripts/live-registered-backing.test.mjs) | Replay with real registered vaults and add the failed-launch, price-limit and nested redemption checks. |
| Revenue and treasury | [Fork evidence and fixture parameters](frontend/docs/MILESTONE-8-FORK-EVIDENCE.md), [contract execution tests](contracts/test/execution.js) | Recreate verified fixtures and collect fresh claim, strategy and boundary evidence on the revision under test. |
| Recovery | [Quick Buy alert browser driver](frontend/scripts/quick-buy-alerts.browser.mjs) | Add controllable mining, same-nonce replacements and selective receipt-read failures. Persist browser traces across reloads. |

For the existing Quick Buy browser pass, set `FRONTEND_URL` to the QA frontend and `TEST_MARKET_TOKEN` to its seeded liquid market, then run `node frontend/scripts/original-quick-buy.browser.mjs`. Its account 2 needs at least 40 USDC for four 10 USDC buys and the fixture must support its other named routes. Seed at least 200 USDC separately for T1. For the USDT driver, follow the [fixture and environment instructions](frontend/docs/MILESTONE-6-USDT.md). Treat these commands as baseline coverage. Implement or drive the remaining checks below before marking their IDs passed.

## Scenario matrix

Run W1, T1 and M1 first. They can share one instrumented browser trace if each assertion has its own result. Then cover alternate wallet, trade and data paths, followed by vault lifecycle, fee distribution, treasury and recovery. Use separate fixture snapshots wherever one case changes another case’s starting conditions.

| ID | Wallet and network | Pass condition |
| --- | --- | --- |
| W1 | With the table loaded, wallet disconnected and allowance zero, click Quick Buy once and accept connection, approval and swap. | One connect prompt, one approval and one swap. Table stays mounted with scroll position intact, the full-page loader never reappears, and the buy completes without a second click. |
| W2 | Point the wallet at a second node with ID 31337 but a different hash at the checked local deployment block. Click Buy. | UI identifies a fork mismatch before any approval or swap request. Correct the wallet RPC and retry successfully. |
| W3 | Pause after approval is mined. Switch account before the swap, then repeat from a clean snapshot with a network switch. | Both variants stop the original buy, retain its approval hash and issue zero swap requests on either account or network. |

| ID | Trading | Pass condition |
| --- | --- | --- |
| T1 | Start with zero router allowance and buy LGTEST twice for 100 USDC each on the same pool. If recreating the fixture, record the replacement token and pool. | Each click yields an exact approval followed by one successful swap. USDC falls by 100 per buy, allowance returns to zero each time and token gains match the receipts. Re-quote the second buy against the changed pool and compare fills. |
| T2 | Preapprove a finite amount above the buy amount. Record the allowance, then Quick Buy. | Only the swap requires a signature. Remaining allowance equals starting allowance less the actual spend and the beneficiary receives at least the reviewed minimum. |
| T3 | On market detail, buy shares and sell a measured portion. | Reconcile each wallet delta with the corresponding transfers and reviewed limits, including fees and decimal rounding. Vault outstanding shares, inventory and collateral stay constant across these secondary trades. |

| ID | Market table and holdings | Pass condition |
| --- | --- | --- |
| M1 | Buy a visible registered token with the table open. Read the row and holdings after confirmation without reloading. | Snapshot reaches or passes the receipt block. At its displayed block, holdings equal wallet balance, spot equals pool price, supply value equals supply × spot, and volume equals the sum of absolute token amounts swapped in the window × spot, within display rounding. Use the shorter of deployment history and 24 hours. |
| M2 | Supply a catalog fixture with the correct candidate address and logo but deliberately false price, volume and supply value. | Asset remains discoverable by address with its metadata. Every displayed market number agrees with an independent fork read or displays unavailable where that read cannot produce a value. |
| M3 | Fail the pool’s log-history query while spot reads succeed. Repeat with a genuine empty swap window. | Failed history shows unavailable volume and a valid spot. A successful query returning no swaps shows zero volume. Record the RPC results and both rendered rows. |

| ID | Launch | Pass condition |
| --- | --- | --- |
| L1 | Launch in kind with two funded constituents and a nonzero creator allocation. | One factory launch event identifies the registered vault, token and pool. Recorded and actual collateral cover the reviewed amounts, creator shares match the event, and inventory plus outstanding equals fixed supply. |
| L2 | Fund a multi-asset launch in USDC, including at least one routed constituent. | Decode the reviewed routes and ceiling. Net spend fits the limit including launch funding, all constituents reach the vault and the correct new market appears once. Account for native gas and fees separately. |
| L3 | Mine the required approval, then invalidate the funded simulation before launch confirmation, for example by consuming the approved wallet’s balance. | Preparation reports the failure. Approval remains visible. No launch request, registry entry, launch event or new market appears. |

| ID | Issuance and redemption | Pass condition |
| --- | --- | --- |
| I1 | Mint a measured quantity in kind and redeem exactly those shares. Record each preview before acting. | Inventory and outstanding move oppositely and return to baseline. Wallet and vault constituent deltas match each rounded preview, including any raw-unit dust retained by the vault. |
| I2 | From a funded noncreator wallet, deposit USDT for exact shares, then redeem those shares to USDT. | Each execution settles atomically. Net USDT spend stays under the cap and proceeds meet the minimum. Share and collateral deltas match funded simulations. Confirm both approvals separately where required. |
| I3 | Move the pool beyond the reviewed spend cap or minimum output between preparation and submission. | Fresh simulation blocks submission or the mined transaction reverts. Compare wallet, router and vault balances just before and after the attempted execution. Earlier approvals, the price-moving trade and gas have separate effects. |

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
| X3 | Allow broadcast, interrupt receipt reads, and click Buy again while the outcome is unknown. Restore reads after mining. | Pending or unknown state preserves the hash and prevents duplicate submission. On restoration the UI resolves the original transaction and holdings agree with the chain. |

## Evidence and completion

Maintain one result per ID with the fixture head, app revision, account, action, expected and actual outcome, transaction hashes, receipt status and block, before/after values, and browser trace or screenshot. For a refused action record the last successful step and the observed count of signing requests. For a missing receipt record the nonce and query the independent RPC before retrying.

The run passes when all 27 IDs and their listed variants have evidence on the same app revision. Mark missing fixtures or unavailable history as blocked. Record a failed assertion with its first differing value, restore the fixture, and rerun the affected cases after a fix. Publish a result count and the outstanding IDs so a green baseline command cannot conceal an untested path.

# Populated vault browser checks

Use the indexed preset on http://127.0.0.1:3000 and the restricted wallet listener on
http://127.0.0.1:8546. Run from the release checkout with Chromium installed.
The test reads the Docker Anvil volume through the running container.
`FUSION_PRESET_PROJECT` defaults to `fusion-demo-indexed`. Keep the isolated
3100 fixture and reset-based fork tests separate.

```sh
npm run demo:preset -- verify
node --import ./scripts/register.mjs --test tests/browser/preset-guards.test.mts
node --import ./scripts/register.mjs tests/browser/preset-browser.mts inspect
node --import ./scripts/register.mjs tests/browser/preset-browser.mts review
node --import ./scripts/register.mjs tests/browser/preset-browser.mts trade
```

These commands default to the stock picker and work with an empty launch
window. To exercise a Clanker, pass an in-window fixture address as the
second argument, after the mode. Use a disposable fork with one writer.
The following checks use the same token throughout.

```sh
node --import ./scripts/register.mjs tests/browser/preset-browser.mts inspect "${TOKEN:?}"
node --import ./scripts/register.mjs tests/browser/preset-browser.mts register "${TOKEN:?}"
node --import ./scripts/register.mjs tests/browser/preset-browser.mts review "${TOKEN:?}"
node --import ./scripts/register.mjs tests/browser/preset-browser.mts trade "${TOKEN:?}"
node --import ./scripts/register.mjs tests/browser/preset-browser.mts mixed "${TOKEN:?}"
```

- `inspect` checks a ready address in the browser and verifies the receipt and digest for Clankers.
- `register` checks selection after the [local worker](CLANKER-INDEX.md#local-registration) registers the token. It requires zero picker route requests and verifies the mined receipt, calldata and digest.
- `review` requires a supported stock or a registered Clanker. It opens the single-asset launch
  review with wallet submissions disabled.
- `trade` creates a single-asset control portfolio with wallet 18, then
  wallet 17 buys and redeems all its purchased shares. The seed and buy
  each use a 5 USDC cap. Population wallets 2 and 3 remain separate.
  The control uses 2% buy and sell fees, 40% accumulation and 60% creator
  allocation of the post-protocol fee.
- `mixed` selects a registered ETH-paired Clanker from Trending and AAPLc from Stocks,
  checks the equal-weight review and launches with wallet 18. Wallet 17 buys,
  redeems half its shares, then sells its remaining shares. Each step checks
  the receipt, exact USDC movement and share balances. The half sale uses a
  separate `partial/` journal.
- If a run failed in `sell-review` or `sell-sign` before any sell intent,
  `exit` checks the original launch and purchase receipts, verifies the
  unchanged position and obtains a new sale review. For example, run
  `node --import ./scripts/register.mjs tests/browser/preset-browser.mts exit "${TOKEN:?}"`.
  The recovery command claims one exit attempt. It cannot repeat the
  launch, approval or purchase.

Each run prints its directory under `test-results/preset-browser/`. Archive
the entire directory including the deployment claim, screenshots, block
and wallet identities, route evidence, reviews, intents, receipts, settlement
deltas in raw units and final status. Preserve any registration evidence with its fork. A trade claim blocks a second submission on the same
deployment even after a restart. On a partial run, reconcile the recorded
intent, nonce and transaction hash before recovery. Keep claims intact.

The preset driver polls the recorded transaction hash directly. Its read
transport retries validated reads on HTTP 429 or 503 within a bounded window.
The wallet sends each signed transaction once through a separate transport.
A timeout requires reconciliation before another attempt.

For other browser flows, reuse `presetFork` in
`tests/helpers/preset-fork.mts` with independent wallet and app RPC providers
and the checksummed token address. It verifies the archived deployment
receipts against the running chain, vault wiring, funding, seeded launches
and app configuration. Call `head()` immediately before every submission.
The vault wallet helper also checks the journal, calldata, nonce and current
block before broadcasting. Run `inspect` again after resume to verify the
original route remains registered.

## Quick Buy

Run each command separately on the populated deployment. The first seeded
vault (D0001) uses the 70/30 basket/creator allocation. Each mode compares
exact shares, fee allocations and the 5 USDC spend cap against the detail
review at the same head, using wallet 17. No other writer may advance the
fork during comparison.

```sh
node --import ./scripts/register.mjs tests/browser/preset-quick-buy.mts review
node --import ./scripts/register.mjs tests/browser/preset-quick-buy.mts buy List
node --import ./scripts/register.mjs tests/browser/preset-quick-buy.mts buy Grid
```

The review run exercises desktop and touch controls, rejection, expiry,
account disconnect and an unavailable route. It simulates expiry and route
loss by overriding browser responses only. Each buy mode allows one
purchase per deployment and view. Grid reloads after broadcast before the
wallet returns the hash. The journal must recover the original transaction
and verify it. Preserve the claims and evidence in
`test-results/preset-browser`, including exact wallet balances,
screenshots, submitted hashes and receipts. Reconcile any incomplete
operation against the wallet and canonical receipts before proceeding.

### Static two-wallet proof

Run after the indexed showcase verification and nested exit. Keep this as
the only writer. The browser uses local public test wallets 18 and 17,
then 13 and 14 for a separate acceptance recording.

```sh
node --import ./scripts/register.mjs tests/browser/preset-static.mts review
node --import ./scripts/register.mjs tests/browser/preset-static.mts trade
node --import ./scripts/register.mjs tests/browser/preset-static.mts trade acceptance
```

The default review is read-only. Each trade launches an equal-value AAPLc
and MSFTc portfolio (BIGTECH or BIGCHECK) with a 5 USDC ceiling and 1% entry
and exit fees. After the protocol share, the creator receives all remaining
fees. The holder rejects an approval, changes the spend to 3 USDC and lets
that review expire on the local pending clock (about five minutes). The
holder then reviews a fresh 2 USDC ceiling. A reload before the wallet
returns the purchase hash exercises journal recovery. The test checks the
reconnected position and activity, sells half, then sells the remainder.

Keep both directories printed during the run under
`test-results/preset-browser/`. The attempt holds the revision, environment,
stage, result and Chromium recordings. The deployment directory holds the
reviews, call intents, receipts, launch prices, reconnect evidence and
settlements. Use `resume` in place of `trade` with the same role selection
on the same running instance after an interruption. It rechecks mined
calls before continuing. An approval without a following call or an
unresolved intent blocks further submission. Reconcile the nonce and
receipt and preserve the original evidence before any further testing.
Do not remove deployment claims. Keep the local browser state file private.

All settlement values are raw units. In `prices.json`, weights are ppm and
unit prices are micro-USDC per whole token. In each settlement, rounding
is the positive remainder over pre-trade supply for a rounded-up buy or
rounded-down redemption. The swap adjustment is the difference between
the pool event and the actual USDC transfer, already included in the
settled swap amount. The holder difference in `summary.json` counts vault
fees plus net swap costs once. Approval and execution gas are separate in
wei. The December 16 archive at Base block 68,001,374 reports 1,980,000
spent and 1,911,177 returned with one raw unit of each asset retained.
Its receipt summaries lack the token transfer and Swap logs needed to
attribute the historical 68,823 difference to individual swaps.

### Existing vaults and overlapping positions

Use `review List default <vault-address>` with the Quick Buy runner for
read-only review of a registered vault. Replace List with Grid or default
with acceptance (buyer 14, reserved for independent verification). The
runner checks the on-chain creator, assets, nesting depth and allocation
weights. It expects matching buy and sell rates. Review attempts both
layouts at desktop and mobile widths, starting with the detail quote.

```sh
node --import ./scripts/register.mjs tests/browser/preset-quick-buy.mts review List default 0x7d2A044cB6c90110aE2389fDaF6A53A4587f899d
```

Use the following **submitting** modes only on a verified isolated copy
on ports 3000 and 8546, with a single writer. Match the original pin,
deployment receipts, contracts and holdings before proceeding. Set
`PARENT` to the checksummed address from a confirmed launch. For a mixed
example use MUI plus GOOGLc, AMZNc, AAPLc, METAc, MSFTc, NVDAc and TSLAc.
Record actual sorted addresses, weights and prices at launch. A test
allocation of 30% MUI and 10% per stock expands to 17 legs. Check that
each of the three shared stocks executes in both the parent and MUI.
A child-only launch can use D0001 and D0002. Run the corresponding
read-only review before buying.

```sh
node --import ./scripts/register.mjs tests/browser/preset-quick-buy.mts roundtrip List default "${PARENT:?}"
node --import ./scripts/register.mjs tests/browser/preset-quick-buy.mts roundtrip Grid default "${PARENT:?}"
```

Roundtrip buys once, checks reconnect and confirmed history, then sells
half the acquired shares and the remainder. It checks the holder and
creator balances, per-vault fees, ordered swaps and net USDC. The seeded
D0003 control keeps its dedicated `nested List` and `nested Grid` modes
with one full sale, two children and four swaps. Each execution starts at
the vault's transfer to the executor. Swap indices distinguish repeated
pools. The checks support direct pairs and one WETH bridge, with separate
V4 hook swaps and netted intermediate currency.

Preserve the original default seeded claim filenames. Additional claims
use deployment hash, vault, buyer, operation mode and view. Each claim
points to a unique evidence directory with immutable per-operation
intents, including separate half and exit directories. An interruption
does not authorize replay. Inspect the original intent, nonce, calldata
hash and canonical receipt before any further action. Quick Buy has no
automatic resubmission or exit recovery. Keep incomplete claims intact
and resolve holdings separately on the same copy.

## Local picker observations

On a disposable copy pinned to Base block 77,231,149, one enabled batch
submitted one DRB registration. The first registered two-way pass appeared
about 26 seconds after enabling the batch. With the budget reset to zero,
the queue held one ready entry and 14 unsubmitted entries. The populated
picker returned 41 Stocks, 3 Clankers, 44 Trending and 115 Fusion rows
after the first mixed launch. All returned 159 distinct identities across
the initial page and continuation. Trending started with noice, AAOIc, DRB,
AAPLc, KIT and ADBEc. These counts depend on the current head and feed.

The populated v2 bootstrap took 604 ms in one sample. A separate sample
during tests took 2,078 ms and the All continuation took 1,077 ms. These
single observations cannot establish a latency percentile. The 100,000
launch fixture took 2,139 ms to read the first page in the same test run.

### Confirmation and recovery

The first KIT and AAPLc launch and buy each mined once. The browser driver
lost receipt reads to HTTP 503. The driver reconciled the journal, nonce,
calldata, receipt block, allowances and balances before continuing. A later
sale review timed out before a wallet submission. Separate wallet reads during
accounting also reached the listener's 600 operations per rolling minute.
The mixed test closes each page and waits one minute after accounting
before requesting the next review. Local dev forks now use the bounded
[wallet burst allowance](CATALOG-SERVER.md) to keep receipt reads moving
through a single purchase. Staging and demo retain the rolling limit.

On the recovered run, the launch spent 4.949995 USDC. The buyer spent
4.949982 USDC and received 2.347215 and 2.351653 USDC on the two exits.
The buyer ended with zero shares. A separate purchase of the existing vault
at block 77,231,354 reloaded the browser after broadcast, before the wallet
returned the hash. Journal recovery found the original purchase, which spent
4.949986 USDC. The buyer sold all purchased shares at block 77,231,355 for
4.694724 USDC. This deployment listed no prior factories.

A separate browser run stopped after approval when the local proxy returned
502. Only the approval mined. The dev proxy retries a listener 503 up to
five times for validated reads, with 5.5 seconds of total backoff inside
the original timeout. This covers longer verification after a redemption.
It preserves rate limiting, request cancellation and the separate write path.

The subsequent full run on the rebuilt frontend used separate disposable
wallets 14 and 12. All confirmations completed automatically. Each journal
entry matched its original transaction, receipt and balance change.

| Operation | Local block | Wallet USDC change | Buyer shares after |
| --- | ---: | ---: | ---: |
| Creator launch | 77,231,357 | −4.949993 | 0 |
| Purchase | 77,231,359 | −4.949986 | 4.820446381974094460 |
| Half redemption | 77,231,360 | +2.347216 | 2.410223190987047230 |
| Final redemption | 77,231,361 | +2.351656 | 0 |

The creator's 4.850993 shares remained outstanding. The purchase took about
87 seconds from approval prompt to purchase prompt. Across the run the browser
recorded 51 RPC 429s, six RPC 502s, ten load 409s and four load 503s. Successful
confirmation does not establish a latency or availability guarantee.

At the settled head the picker returned 160 distinct All entries, 116 Fusion,
44 Trending, 41 Stocks and three Clankers. Bootstrap took 670 ms and the All
continuation took 381 ms. The latest 20 provider rows comprised three ready,
13 awaiting registration, three missing proofs and one unsupported currency.
The ranking changed during the run. The observation budget remained at zero
after the single DRB registration.

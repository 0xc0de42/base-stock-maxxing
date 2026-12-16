# Populated V6 browser checks

Use the indexed preset on http://127.0.0.1:3000 and Anvil on
http://127.0.0.1:8545. Run from the release checkout with Chromium installed.
The test reads the Docker Anvil volume through the running container.
`FUSION_PRESET_PROJECT` defaults to `fusion-demo-indexed`. Keep the isolated
3100 fixture and reset-based fork tests separate.

```sh
npm run demo:preset -- verify
node --import ./scripts/register.mjs --test tests/browser/v6-guards.test.mts
node --import ./scripts/register.mjs tests/browser/preset-browser.mts inspect ax1
node --import ./scripts/register.mjs tests/browser/preset-browser.mts register ax1
node --import ./scripts/register.mjs tests/browser/preset-browser.mts review ax1
node --import ./scripts/register.mjs tests/browser/preset-browser.mts trade ax1
```

Replace `ax1` with `emmet` or `boar` for a WETH route. Use one writer at a
time. Leave normal browsing and the route scanner running.

- `inspect` is the default. It looks up the address in the browser, blocks
  registration and checks the receipt and route digest if registered.
- `register` requires a zero digest and allows one matching picker request.
  It checks the verifier, mined receipt, route calldata and digest. After
  a timeout, run `inspect` and reconcile the registration before retrying.
- `review` requires a registered token. It opens the single-asset launch
  review with wallet submissions disabled.
- `trade` creates a single-asset control portfolio with wallet 18, then
  wallet 17 buys and redeems all its purchased shares. The seed and buy
  each use a 5 USDC cap. Population wallets 2 and 3 remain separate.
  The control uses 2% buy and sell fees, 40% accumulation and 60% creator
  allocation of the post-protocol fee.
- If a run failed in `sell-review` or `sell-sign` before any sell intent,
  `exit` checks the original launch and purchase receipts, verifies the
  unchanged position and obtains a new sale review. For example, run
  `node --import ./scripts/register.mjs tests/browser/preset-browser.mts exit emmet`.
  The recovery command claims one exit attempt. It cannot repeat the
  launch, approval or purchase.

Each run prints its directory under `test-results/preset-browser/`. Archive
the entire directory including the deployment claim, screenshots, block
and wallet identities, route evidence, reviews, intents, receipts, settlement
deltas in raw units and final status. Preserve the first registration before
seeding a showcase. A trade claim blocks a second submission on the same
deployment even after a restart. On a partial run, reconcile the recorded
intent, nonce and transaction hash before recovery. Keep claims intact.

For other browser flows, reuse `presetFork` in
`tests/helpers/preset-fork.mts` with independent wallet and app RPC providers
and the checksummed token address. It verifies the archived deployment
receipts against the running chain, strategy wiring, funding, seeded launches
and app configuration. Call `head()` immediately before every submission.
The V6 wallet helper also checks the journal, calldata, nonce and current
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

# Clanker Vault market execution

The vault handles USDC and registered child shares directly. Other constituents use the immutable `ClankerVaultExecution` registry. It dispatches exact output buys and bounded exact input sales to `AeroStockExecutor`, `V4Executor` or the typed routes on `FusionExecutor`. The registry checks payer and recipient balance deltas, refunds the unused purchase cap, and clears approvals. Nested vaults each enforce their own fee policy.

The Aerodrome adapter and its first 14 stock/pool identities come from `Fusion-Strategy-V4.zip`. `A3StockPools.sol` is now generated from the 41 pools in `cstockPools.json`, and one adapter accepts at most 64. Deployment selects a subset of that list. On Base, the adapter pins the factory, USDC, and the approved pool identity. Swaps recheck pool identity and authenticate the active swap callback. The vault must receive or sell the requested amount in raw token units. A partial fill reverts.

An existing Clanker market is configured with its asset and original tick spacing. The registry checks the native factory's token registration and pool ID, the hook's initialized pool configuration, the USDC pair, and the existing executor's routes in both directions. For a settlement-only deployment, all three optional contract arguments are zero and the Clanker market list is empty. Asset kind reads describe registered routes. A quote or funded simulation still determines current execution availability.

`npm --prefix contracts test -- test/clanker-vault-execution.js` covers a local stock round trip, slippage, partial fills, refunds and route validation with CL10 fixtures. On a separate Anvil fork at Base block 68,001,374, USOV (`0x5e5a06bC36e70A8af64316472DE18f3ceF94ccCc`) passed a funded USDC round trip through the actual v5 pool at tick spacing 200. Two leaf vaults holding USOV then supported a funded parent purchase, sale and complete exit. Recorded hashes and raw balances are in `test-results/clanker-vault/funded-native-roundtrip.json` for that disposable fork.

## Indexed native ETH routes

The local indexed registry on chain 31337 adds ETH-paired Clanker v5
markets under route policy 2. Execution version stays 5. Direct USDC and
WETH paths remain available. The fixed-market registry described above
keeps its own constructor rules.

The [approved path](../../packages/catalog-contracts/src/native-route.ts)
starts with the unhooked ETH/USDC V4 pool (fee 500, tick spacing 10).
The second key pairs ETH with the launched token at tick spacing 200 and
fee field zero. The v5 hook can charge a dynamic fee. Registration checks
the issuer, token, hook, pool identity and active liquidity. A zero currency
address denotes intermediate ETH only. The wallet continues to approve
and settle purchases in USDC.

For exact output the executor swaps the token leg first and buys precisely
the ETH owed. For exact input it sells the token and converts all ETH
proceeds to USDC. Both hops share one PoolManager unlock. The executor
checks intermediate deltas before settling the ERC-20 endpoints. The local
registry also checks that its own ETH and WETH balances and those of the
market executor and router are unchanged. Price limits, deadlines and the
funded preview still apply. See the [bridge evidence](NATIVE-BRIDGE.md)
and [deployment procedure](INDEXER-CUTOVER.md#native-eth-route-policy).

## On-demand registration

The [route contract](../../packages/catalog-contracts/src/vault-route.ts)
requires `chainId`, `factory`, `executor`, `token` and `readOnly: true` for
`POST /api/v1/assets/route-check`. Fusion reads the saved path and current
evidence. It returns `ready` with a block and hash, `registration_required`,
`unavailable` or `retry`. A launch miss during backfill yields `INDEXING`.
A definitive miss yields `NO_LAUNCH`. No check can register a path.

Only [explicit selection](../../frontend/src/fusion/index/routeSelection.ts)
on a capable 31337 fork can request `POST /api/v1/assets/route-register`
with the four identity fields. The private reader repeats the buy and
reverse sale on the saved path. The launcher independently validates the
binding, launch and route digest, simulates registration and owns the
verifier signer. A matching registration needs no write. Draft restoration,
refresh and retry never submit. Preserve uncertain submissions for
[read-only reconciliation](INDEXER-RUNTIME.md#restart-after-an-uncertain-registration).

A ready route establishes registration. The actual basket still needs a
funded simulation. `LocalVaultPreview` uses one discarded `eth_call` to
create the basket, deposit from another address and sell those shares back
to USDC. It refuses a basket when any asset, also inside a nested basket,
rounds to zero in that sale. Its account needs a USDC balance and allowance
of two launch caps. The local factory enforces a 5 USDC launch cap. Future
liquidity can change after review.

## Local Base markets

The separate historical fixed-market fixture pins Base block 68,001,374. Ordinary Anvil 1.5.1 fails
with `OpcodeNotFound` on native cStock calls. The expanded deployment uses
[Base Anvil](https://github.com/base/base-anvil/releases/tag/v1.5.1) with
`--base` for B20 execution. All stocks in the bundled registry use their
Aerodrome USDC pools. AX1 and USOV use native Clanker v5 USDC pools.

On chain 31337 only, the deployment can also register older Clanker assets
using constructor-supplied paths. LUM and DIME use Uniswap v3 via WETH.
boar, Emmet and ClawBank use Uniswap v4 via WETH with their original hook.
The executor validates the buy and reverse sell paths during registration.
Quotes use the stored path. The app cannot supply a replacement path.
Existing positions retain their execution evidence. Only a current
[eligible launch](CLANKER-INDEX.md) can enter the picker.

The funded fork check covers every stock the executor accepts in baskets of up to ten, the six
requested Clanker assets together and an AAPLc/AX1 basket. Each case
creates a portfolio, buys from a second wallet and sells those shares to
USDC. The test restores its snapshot after each case, so use a disposable
fork with no other writers.

```sh
DISPOSABLE_VAULT_FORK=1 RPC_URL=http://127.0.0.1:18548 \
  VAULT_MANIFEST=.demo-local/vault-rollout/base-markets.json \
  node --import ./scripts/register.mjs tests/fork/vault-base-markets.mts
```

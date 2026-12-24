# Clanker Vault market execution

The vault handles USDC and registered child shares directly. Other constituents use the immutable `ClankerVaultExecution` registry. It dispatches exact output buys and bounded exact input sales to `AeroStockExecutor`, `V4Executor` or the typed routes on `FusionExecutor`. The registry checks payer and recipient balance deltas, refunds the unused purchase cap, and clears approvals. Nested vaults each enforce their own fee policy.

The Aerodrome adapter and its first 14 stock/pool identities come from `Fusion-Strategy-V4.zip`. `A3StockPools.sol` is now generated from the 41 pools in `cstockPools.json`, and one adapter accepts at most 64. Deployment selects a subset of that list. On Base, the adapter pins the factory, USDC, and the approved pool identity. Swaps recheck pool identity and authenticate the active swap callback. The vault must receive or sell the requested amount in raw token units. A partial fill reverts.

An existing Clanker market is configured with its asset and original tick spacing. The registry checks the native factory's token registration and pool ID, the hook's initialized pool configuration, the USDC pair, and the existing executor's routes in both directions. For a settlement-only deployment, all three optional contract arguments are zero and the Clanker market list is empty. Asset kind reads describe registered routes. A quote or funded simulation still determines current execution availability.

`npm --prefix contracts test -- test/clanker-vault-execution.js` covers a local stock round trip, slippage, partial fills, refunds and route validation with CL10 fixtures. On a separate Anvil fork at Base block 68,001,374, USOV (`0x5e5a06bC36e70A8af64316472DE18f3ceF94ccCc`) passed a funded USDC round trip through the actual v5 pool at tick spacing 200. Two leaf vaults holding USOV then supported a funded parent purchase, sale and complete exit. Recorded hashes and raw balances are in `test-results/clanker-vault/funded-native-roundtrip.json` for that disposable fork.

## On-demand registration

The [indexed local demo](CLANKER-VAULT-DEMO.md#indexed-local-deployment)
deploys `LocalClankerVaultFactory` and `LocalClankerVaultExecution` on
chain 31337. A picker selection can cause a **local verifier transaction**
even before a wallet connects. `POST /api/v1/assets/route-check` accepts
only `chainId`, `factory`, `executor` and `token` in a JSON body.
The [response contract](../../packages/catalog-contracts/src/vault-route.ts)
returns `ready` with a block and hash, `unavailable` with a reason or
`retry` for temporary failures. A missing index returns `INDEX_UNAVAILABLE`.
An exact miss during backfill returns `INDEXING` when the receipt provider
responds successfully. RPC failures remain retryable. Disabled local
registration returns `REGISTRATION_DISABLED`. A mismatched deployment
returns `WRONG_DEPLOYMENT`. Invalid request data returns HTTP 400.

The verifier checks the registered route digest against the launch route
on repeat requests. Unregistered paths must pass a read-only simulation of
the deployed registration validator. Unsupported quote addresses return
`UNSUPPORTED_CURRENCY`, including native ETH. A V4 locker reporting a
consistent but unapproved hook returns `UNSUPPORTED_HOOK`. Inconsistent
factory and locker evidence remains `UNSUPPORTED_POOL`. A transport failure
with missing revert data can be retried. A reverted reverse quote or zero
net sale proceeds returns `SALE_FAILED`.

For an unregistered token the backend checks Base launch evidence, the
local fork pin and token code. It derives the original V3 or V4 pool and
quotes both directions at a single block for approximately 1 USDC of
spot output. The allowed path uses USDC directly or one internal WETH hop.
Account 16 submits the registration separately from the creator's purchase.
The executor checks both routes, enforces the issuer and pool policy and
stores an immutable route per token. V0 and v1 depend on the verifier for
receipt-derived position IDs. This trust model is limited to the local demo.

A ready route establishes registration. The actual basket still needs a
funded simulation. `LocalVaultPreview` uses one discarded `eth_call` to
create the basket, deposit from another address and sell those shares back
to USDC. It refuses a basket when any asset, also inside a nested basket,
rounds to zero in that sale. Its account needs a USDC balance and allowance
of two launch caps. The local factory enforces a 5 USDC launch cap. Future
liquidity can change after review.

## Local Base markets

The Base fork pins state at block 68,001,374. Ordinary Anvil 1.5.1 fails
with `OpcodeNotFound` on native cStock calls. The expanded deployment uses
[Base Anvil](https://github.com/base/base-anvil/releases/tag/v1.5.1) with
`--base` for B20 execution. All stocks in the bundled registry use their
Aerodrome USDC pools. AX1 and USOV use native Clanker v5 USDC pools.

On chain 31337 only, the deployment can also register older Clanker assets
using constructor-supplied paths. LUM and DIME use Uniswap v3 via WETH.
boar, Emmet and ClawBank use Uniswap v4 via WETH with their original hook.
The executor validates the buy and reverse sell paths during registration.
Quotes use the stored path. The app cannot supply a replacement path.
The catalog can recover an older token's identity when it is listed in the
local registry, has the matching route kind on chain and is present in the
reviewed address list. This fallback carries no price history or ranking.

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

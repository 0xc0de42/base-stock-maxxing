# V4 spot valuation

`src/fusion/live/valuation.ts` supplies display-only marks for the recorded
Fusion basket. It reads the configured V4 PoolManager at the same block as the
portfolio snapshot. It does not quote a trade, select a slippage limit, replace
the independent treasury oracle, or assume the settlement token is worth one
US dollar.

## Interface and units

```ts
readSpotValuation(provider, manifest, quoteTokenMetadata, liveMarket, block)
```

The returned `SpotValuation` contains:

| Field | Meaning |
| --- | --- |
| `assetValuesQuote` | Each recorded collateral amount marked in raw settlement-token units, or `undefined` when its route cannot be priced. |
| `strategyCashQuote` | Current accumulation and retirement cash plus their pending held-cash splits. |
| `backingQuote` | Sum of all known collateral marks and strategy cash; unavailable if any nonzero collateral leg is unpriced. |
| `navQuote` | Raw settlement units per one whole portfolio share, using outstanding shares as the denominator. |
| `poolPriceQuote` | Native share-pool spot mark in raw settlement units per one whole share. |
| `block` | Number, hash and timestamp of the snapshot used for every storage read. |
| `warnings` | Missing prices/liquidity, reorg/read problems and the display-only nature of the marks. |

Creator credit and pending creator revenue are excluded from holder backing.
Native fees not yet delivered to the vault are also excluded: their actual
treasury split has not yet been recorded. They remain separately visible as
unclaimed revenue. A zero outstanding supply has no per-share NAV.

## Registered Clanker pools

For an in-kind Clanker constituent with an empty swap route, the original
launch form and live portfolio view can use the token’s registered launch pool
for pricing. A legacy V3 pool must match the canonical Base Uniswap V3 factory’s
`getPool(token0, token1, fee)` and have positive active liquidity. A V4 launch
pool must match its Clanker registration and have positive active liquidity
in the canonical Base PoolManager. Each read uses the pricing block.

When the registered pool is paired with WETH, the USDC settlement mark uses the
canonical 0.05% USDC/WETH V3 pool for the second price. Native ETH pools use the
same bridge at one wei per wrapped wei. Amounts retain their integer raw-unit
ratios until the final basket allocation or collateral valuation. If a leg is
unavailable, launch sizing fails and current NAV is unavailable for portfolios
holding a positive amount of that asset. Quote-funded actions require a separately
validated executor route.

## Exact storage source

The storage layout is pinned to `@uniswap/v4-core@1.0.2`, the same dependency used
by the delivered contracts:

- `src/types/PoolId.sol`: the pool ID is `keccak256(abi.encode(poolKey))` over five
  full ABI words.
- `src/libraries/StateLibrary.sol`: the PoolManager pools mapping is at slot `6`.
  Its pool state starts at `keccak256(abi.encodePacked(poolId, bytes32(uint256(6))))`.
  Slot0 is at this location; active liquidity is at offset `3`.
- `src/types/Slot0.sol`: the low 160 bits of slot0 hold `sqrtPriceX96`.
- `StateLibrary.getLiquidity`: active liquidity is the low 128 bits at its slot.
- `src/Extsload.sol` / `src/interfaces/IExtsload.sol`: the public sparse
  `extsload(bytes32[])` method returns these slots in the requested order.

The frontend batches both words for every unique pool in one sparse read. It
uses the manifest's PoolManager; on Base it also requires the canonical address
`0x498581fF718922c3f8e6A244956aF099B2652b2b`. It does not require deploying a
StateView wrapper or a price oracle. It verifies the RPC chain and rechecks the
snapshot block hash before returning a mark.

SHA-256 hashes of the exact installed source files used for this implementation:

| File in `@uniswap/v4-core@1.0.2` | SHA-256 |
| --- | --- |
| `src/libraries/StateLibrary.sol` | `eebdbc1b6e431072ce5521b9e1b603d43831e3b6e062743e6665e070d5cf8a1a` |
| `src/types/PoolId.sol` | `548424ac50ad58212545da70207283fb8990731578c115c85d5acbcb0e1d3c9f` |
| `src/Extsload.sol` | `ac157c05d62562eed212cdf290046a85d192e7b1f8aba69c3ce358b0ebac4279` |

Primary references:

- <https://github.com/Uniswap/v4-core/blob/main/src/libraries/StateLibrary.sol>
- <https://github.com/Uniswap/v4-core/blob/main/src/types/PoolId.sol>
- <https://github.com/Uniswap/v4-core/blob/main/src/Extsload.sol>
- <https://developers.uniswap.org/docs/protocols/v4/guides/state-view>

The package version and hashes above identify the pinned implementation; the
linked repository's main branch may change.

## Arithmetic

For a pool ordered as currency0/currency1, its raw-unit spot ratio is
`sqrtPriceX96² / 2¹⁹²` currency1 units per currency0 unit. The reverse direction
uses its reciprocal. The module follows each configured route from settlement
token to collateral token, multiplying exact bigint rational fractions and
cancelling common factors. It divides the collateral raw amount by this ratio
and rounds down once, when producing the final raw settlement amount.

No extra decimal multiplier belongs inside the pool ratio: the pool price
already relates raw units. Token decimals matter when the interface formats
settlement amounts and when one whole share is represented as
`10 ** shareDecimals`. This works for six-decimal and eighteen-decimal assets in
either currency order, without a floating-point price conversion.

Routes must connect the specified tokens and contain at most three hops, matching
the delivered executor. Missing routes, disconnected routes, uninitialized pools
and zero active liquidity make a nonzero collateral leg unknown. A known zero
collateral amount contributes zero without requiring a market price. Settlement
collateral is already denominated in the output unit and contributes its exact
recorded amount. Native share-pool marking is independent of whether every basket
leg is available.

## Practical limits

These marks describe the pool's marginal price at one block. They exclude native
hook fees, dynamic trading fees, liquidity depth, price impact and execution
limits. Pools can move between reads and submission. Actual issue/redeem/trade
previews use contract simulation and explicit limits through the common backend;
treasury actions continue to use their independent V3 reference guard.

All final outputs use integer raw settlement units and round down. Very small
per-share values can therefore round below one raw unit. The module does not
invent historical charts, USD conversion or a guaranteed redemption value.

## Verification

`scripts/live-valuation.test.mjs` checks slot packing and masking, pool
deduplication, six/eighteen-decimal currency orientations, multihop precision,
outstanding supply, creator-credit exclusion, unavailable state, zero liquidity,
wrong-chain reads and reorgs.

The common chain integration test additionally compares the frontend's decoded
sqrt price and active liquidity against a Solidity fixture using the pinned
`StateLibrary.getSlot0` and `getLiquidity`, after real PoolManager swaps. That
comparison passes in both independent Clanker and Bankr test configurations.

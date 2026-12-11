# Historical ABI fixtures

These JSON ABIs support route and holder-claim regression fixtures only. The Bankr launch implementation and planner have been retired. The source notes below describe the former implementation. No deployable bytecode is retained here.

# Bankr native adapter: provenance and integration conditions

This adapter integrates Bankr's own launch factory, Hook, fixed-supply token,
vesting escrow and fee ledger. It does not substitute a Bankr IndexVault for
Fusion's basket accounting, and it does not use the deprecated Bankr/Clanker
launch route or the hosted Agent API.

## Verified sources

The interface definitions in `IBankrNative.sol` preserve the field order, integer
widths, function arguments and return values of the following official sources.
Their compiler pragma was changed from 0.8.26 to 0.8.39 and their structs were
namespaced; this is an ABI subset, not a replacement implementation of Bankr.

- Official SDK: <https://github.com/BankrBot/launch-sdk>, commit
  `edd0f73d6075f82defa4964984e59d64d0da399f` inspected on 2026-12-08.
- Published npm package: `@bankr/launch-sdk@1.0.0`;
  <https://registry.npmjs.org/@bankr/launch-sdk/-/launch-sdk-1.0.0.tgz>.
  Published SHA-512 was verified against the downloaded archive:
  `Gt94ZxXPd0RcS6pezZSGsd+xtOu1NY/X0MKYQXwZIlDWFdzC9mGGCxnzDv1KV1vUuYeKsBLHYCRMxXbv1JhA8w==`.
- The SDK deployment manifest identifies contract source commit
  `5bffed4ea0936473fb09c6fd027312762f5bf692`, Base chain ID 8453.
- Factory exact-match source:
  <https://sourcify.dev/server/v2/contract/8453/0x8cdE4Edb9A51909eef93F102f5Ce1b950769792E?fields=all>.
- Ledger exact-match source:
  <https://sourcify.dev/server/v2/contract/8453/0x7C836e937831Cd5931A1ACbB9117dF9714D7d1F7?fields=all>.
- Escrow implementation exact-match source:
  <https://sourcify.dev/server/v2/contract/8453/0xa93b63846dcDf351B489d9b528aFe9a670FC7592?fields=all>.
- Settings exact-match source:
  <https://sourcify.dev/server/v2/contract/8453/0xdaaee43D50D7b081C6b990eD362E2d4cFc56e1aa?fields=all>.
- Launchpad registry exact-match source:
  <https://sourcify.dev/server/v2/contract/8453/0x893Bfef8dD523e9cf28f91498eE305Cbeb37ac80?fields=all>.
- Token deployer and token exact-match source:
  <https://sourcify.dev/server/v2/contract/8453/0x9176b7E0dd4A8d1d42aFA4a13FB254d74F2E095f?fields=all>.
- Configuration documentation:
  <https://docs.bankr.bot/token-launching/launch-sdk/configuration/>.
- Options documentation:
  <https://docs.bankr.bot/token-launching/launch-sdk/options/>.
- Fee documentation:
  <https://docs.bankr.bot/token-launching/launch-sdk/fees/>.
- Chain/deployment documentation:
  <https://docs.bankr.bot/token-launching/launch-sdk/chains/>.

The reviewed response/source hashes and matching status are included in
`validation/native-bankr-source-manifest.json`; raw source responses are retrievable
from the URLs above. Every exposed native function's
selector and output shape was compared with the SDK's published ABI, including
`launch = 0x3dea0225`, `computeTokenAddress = 0x199db4c4`,
`setClaimRestricted = 0x4cdccbef`, `setClaimOperator = 0x020a7515`,
`settle = 0x10826694`, and `withdrawFor = 0xf745e7a9`.

## Inventory and backing

For total cap `T`, desired initial outstanding supply `S`, nominal curve
allocation `P`, and a native launch buy delivering `B` shares:

| Destination | Shares |
|---|---:|
| Zero-duration escrow, beneficiary the Fusion vault | `T − P` |
| Native launch curve before the launch buy and rounding dust | `P` |
| Launch buy delivered through the adapter to the vault | `B` |
| Inactive Fusion inventory after finalization | `T − S` |
| Creator receives after finalization | `S − P + B` |

All `S` outstanding shares, including those remaining in native liquidity, must
be backed by the initial basket. Core Fusion deposits that collateral before the
native launch and finalizes inventory in the same transaction. The adapter
requires `0 < P <= S <= T`, `P < T`, and allocation no greater than 99.99% of
supply; the selected pad may impose a stricter bound.

Bankr's curve is initially one-sided. `quoteBudget` is an optional purchase from
that curve, not an instruction to mint a conventional two-sided V2 LP. The native
factory's optional launch buy pays its steady native fee and is subject to the
native maximum buy. Remaining quote is returned to the Fusion factory. The
factory's LP math sends unplaced sale-token rounding dust to `0xdead`; that dust
remains in ERC20 totalSupply and is conservatively still counted as outstanding
and backed. These are native launch mechanics, not identical V2 pool seeding.

## Required call sequence

1. Before native launch, the vault calls the actual fee ledger's
   `setClaimRestricted(true)` and `setClaimOperator(adapter, true)`.
2. The adapter sends the native launch with the vault as its only creator fee
   recipient and its only extra allocation recipient. The immediate allocation
   has `cliff = 0`, `duration = 0`, `push = false`; `startTime = 0`.
   It also sets `vestingRecipient = vault`, `allowCodeVestingRecipient = true`,
   and `vestBps = 0`: the native factory checks the contract-recipient flag even
   when the separate creator-vesting percentage is zero.
3. After launch, the vault calls the returned holder distributor's
   `excludeSelf()`, then the returned escrow's `release(0)`. `release` has no
   return data. These actions are in the outer creation transaction.
4. Core Fusion moves inactive supply into its PoolManager-backed inventory
   custody and distributes creator shares. PoolManager is excluded from native
   holder rewards; the vault's own exclusion prevents temporary inventory from
   collecting its own token's holder rewards.

Bankr's token calls its immutable holder reward hook during transfers. Mandatory
Bankr holder rewards remain a native economic feature even when the adapter's
optional creator holder allocation is zero. The optional creator `holdersBps`
slice streams the pool's quote. The holder leg funded from Bankr's own cut can
pay BNKR or quote according to native holder-leg configuration; it is separate
from that optional creator slice.

## Fees, timing and immutable policy

The adapter claims through `settle([creatorBucket, decayBucket], [vault])`, then
`withdrawFor(vault, [quote])`. `collectFeesFor` is deliberately not used: the
verified implementation permits that method only for protocol sinks, not an
ordinary vault operator. Pending revenue includes both bucket claims and the
vault's already settled quote balance on the ledger. No claimant can redirect
payment to itself. Adapter claims are callable only by the registered vault or
the Fusion factory; restricted ledger claims prevent outsiders changing claim
timing around Fusion's issuance accounting.

Bucket IDs use the native `keccak256(abi.encodePacked(poolId, "creator"))` and
`"decay"` formulas. The adapter rejects a launch if its creator bucket permits
community takeover. Metadata administrator is zero, fixing launch metadata.

`NativeConfig` is a small launch-plan structure, not arbitrary native calldata.
It allows start tick, curve, independently chosen flat buy/sell fees up to 10%,
native quote-holder and auto-LP slices, nominal pool supply, minimum launch-buy output, native plan pins, and native
authorization/price attestations. It pins the expected resolved terms, predicted
token, and pad payees. `buildParams` permits empty pins for initial offchain
resolution; the executing `launch` requires all three pins.

Optional native quote-holder dividends and auto-LP are selectable in `NativeConfig`
as `holdersBps` and `autoLpBps`. Their sum must be below 10000 bps, leaving a
positive creator-side residual for the Fusion vault. They use the native pad's
resolved streaming and compound terms. There is no arbitrary reward-token picker.

The adapter deliberately sets these **optional native features** to zero:
Bankr buybacks, referrals, vest-to-holders, decaying launch fees, and extensions.
Bankr supports them. Fusion retirement returns bought shares to its own inactive
inventory; the adapter does not replace that with Bankr's native buyback path.
The flat buy/sell fee has no finite-duration expiry in this adapter. Native Bankr
fees and mandatory holder rewards still apply. The adapter requires zero additional launchpad operator
share, so the chosen launchpad must have compatible payees. These limits are
adapter policy, not claims about upstream capability.

## Deployment conditions and verification limits

- The adapter is bound immutably to one Fusion factory, one native factory and
  one launchpad ID. Deploy with the precomputed Fusion factory address. The
  native launcher in prediction and signed authorizations is the **adapter**.
  Predict the vault using `FusionFactory.predictVault(creator, config.salt)`.
  The native salt is `keccak256(abi.encode(vault, config.salt))`, exposed by
  `buildParams`; this avoids the native escrow's cross-creator salt collisions.
  Outside local chain ID 31337, deployment requires Base chain ID 8453 and the
  canonical factory, ledger, hook and PoolManager from the verified source.
  The adapter pins that hook generation for its lifetime. An upstream hook
  rotation requires review and a new adapter instead of changing this system.
- The native factory is deployed with `launchGated = true`; only Bankr pad 0
  can launch while that gate is set, and pad 0 always needs Bankr authorization.
  A registered open Fusion pad works only after the native gate permits it.
  Current live gate state was not established: the attempted public Base RPC
  endpoint returned HTTP 403. Source verification is not a claim of present
  operational access. The adapter never bypasses this gate.
- The pad must allow immediate builder allocations, the requested vested
  percentage, zero wallet cap duration, requested curve/fees, and zero operator
  share; it must not enable community takeover. New pads default to a 50%
  allocation ceiling, so a larger Fusion reserve requires compatible configured
  pad bounds. Native global bounds still apply.
- The selected quote must be enabled in native settings. Chainlink-priced quotes
  or a required signed price attestation follow the native rules. Unlisted quotes
  require the native owner/pad flag and use launcher-selected pricing without a
  native USD feed bound. Native auto-LP additionally needs configured quote/pad
  compound amounts: positive floor, cap no smaller than floor and at least two
  raw quote units, plus compatible cadence/band/fee guards. Native resolution
  checks these conditions. Fee-on-transfer
  quotes are rejected by exact incoming budget accounting.
- WETH is supported through the verified contract's approved ERC20 path. The
  SDK chooses ETH for its WETH first buy, but `LaunchPool.devBuy` explicitly has
  a `devBuyAmountIn > 0` ERC20 branch with no WETH exclusion. This adapter keeps
  the caller's WETH funding in that branch, never unwraps it, sends `msg.value=0`,
  and resets the native factory allowance. This is a source-verified distinction
  between the SDK's convenience path and the native contract interface.
- The wrapper does not manufacture a Uniswap V2 TWAP for native v4 pools.
  Bankr extension quotes are static calls; optional after-swap callbacks can be
  skipped on sells, fail without reverting the swap, and are not invoked for the
  launch buy. They cannot by themselves provide an exact complete cumulative
  price oracle. Treasury execution needs the separately configured Fusion price
  guard; in-kind issuance and redemption do not rely on that guard.
- Unit/integration tests use explicit mocks and ABI checks. A successful local
  test is not a fork test, an audit, or proof that a chosen live pad admits the
  launch. Verify native bytecode, gate, pause, pad terms, quote pricing and
  resolved plan on Base before deployment or use.

# Fusion Clanker v5 integration

## Reviewed version and contract identities

Reviewed on 2026-12-08. `ClankerV5Spec.sol` contains ABI-compatible subsets of the
actual deployed v5 factory, hook, launch-buy adapter, token, dividend tracker and
fee escrow. It does not describe a generic or invented launch interface.

The official SDK snapshot is
[`clanker-devco/clanker-sdk` at `336375a39e449bfdc8c65af7458770a29007393c`](https://github.com/clanker-devco/clanker-sdk/tree/336375a39e449bfdc8c65af7458770a29007393c),
package version `5.1.0`. Relevant documentation is
[`docs/v5.md`](https://github.com/clanker-devco/clanker-sdk/blob/336375a39e449bfdc8c65af7458770a29007393c/docs/v5.md)
and the [official v5 core contract reference](https://clanker.gitbook.io/documentation/references/core-contracts/v5).

| Base contract | Address | Sourcify result |
| --- | --- | --- |
| Native factory | `0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0` | `match` for creation/runtime; not `exact_match` |
| Native hook | `0x5E320eA6278107968C119942E57d876c5F922AcC` | `exact_match` for creation/runtime |
| Fee escrow | `0x5dd237d1f716C65426CCd2FAe82B95109825FA61` | `exact_match` for creation/runtime |
| Launch-buy adapter | `0xb1C24BF5dD08f8EEB948f6911ab253B482Ede544` | `exact_match` for creation/runtime |
| Uniswap v4 PoolManager | `0x498581fF718922c3f8e6A244956aF099B2652b2b` | Canonical Base manager, checked throughout the integration |

The first four verified-source responses are available at:

- [Factory source and ABI](https://sourcify.dev/server/v2/contract/8453/0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0?fields=all)
- [Hook source and ABI](https://sourcify.dev/server/v2/contract/8453/0x5E320eA6278107968C119942E57d876c5F922AcC?fields=all)
- [Escrow source and ABI](https://sourcify.dev/server/v2/contract/8453/0x5dd237d1f716C65426CCd2FAe82B95109825FA61?fields=all)
- [Launch-buy adapter source and ABI](https://sourcify.dev/server/v2/contract/8453/0xb1C24BF5dD08f8EEB948f6911ab253B482Ede544?fields=all)

All factory, hook and escrow ABI entries in the pinned SDK were compared with
the corresponding verified deployed ABIs. The extracted subsets used here were
also checked by function signature. `createLaunchAndBuy` has selector
`0x527abb34`; `poolConfig(bytes32)` is `0x0885f732`;
`claimFor(address,address)` is `0xb4ba9e11` and
`claimTo(address,address)` is `0x34a1ca89`.

The deployed native Solidity sources use 0.8.26; Fusion compiles its own adapter
against the same ABI using Solidity 0.8.39, optimizer 200 runs, via IR, Cancun,
OpenZeppelin 5.6.1 and Uniswap v4-core 1.0.2.

### SHA-256 of reviewed native source contents

Paths are those inside the downloaded verified source bundle, not project-local
implementation files. The packaged receipt is `validation/native-source-manifest.json`; the source
responses can be retrieved from the exact URLs above.

| Verified source path | SHA-256 |
| --- | --- |
| `src/tax/TaxLaunchpadFactoryCore.sol` | `83ef4d5796b856570a49bb59cc4f2e36896e639b6bb0a3acbae7c089848ab285` |
| `src/tax/TaxLaunchOperations.sol` | `6907796156bc746762cf82b8367c16c87d6510a55c38fcad95fc35adec549955` |
| `src/tax/TaxLaunchValidation.sol` | `984363fcc1804e6f352010811979f312b16e5c86241786960c630ad358296cd7` |
| `src/tax/TaxLaunchHook.sol` | `f73e717570e57c0a6bc218e66533c6223c9e5754e6e4c9f42c680ef0cc1869c0` |
| `src/tax/TaxLaunchToken.sol` | `c9a5eafb0b2efdeedb0a648f1aff682decf09c65b5d26d75112f187d13d36dae` |
| `src/tax/TaxDividend.sol` | `47ecd6cf003edf6d720b90f73ec074f467ec52a253da73601a24bff13dcc6b1f` |
| `src/tax/TaxFeeMath.sol` | `810c1653234afe841a41ab88957151f9217c28d22a2198176d9a9599ded36457` |
| `src/FeeEscrow.sol` | `21a7f81a3038297c77d1af81b578f2d76e64bb6ce9ac55bf30b0dbe7cfa589e4` |
| `src/LaunchBuyAdapterBase.sol` | `36bcbe5ed82022bac326db11f9d3d5091e97d7c122ccbf23c494f01fb46427dc` |
| `src/SwapXLaunchBuyAdapter.sol` | `3fce1d6163d1df533f4c1431ce04d271ddf4154f756f38648345c71b9a591290` |
| `src/interfaces/ISwapX.sol` | `a013710f41c92a94bad3da34b4a11f94598fc3622192abd0736ee1c28deebcb6` |

## Concrete launch path

Deploy `FusionClankerAdapter(nativeFactory, nativeBuyAdapter)`. On Base the
constructor pins all five canonical addresses above and checks their reciprocal
wiring. Chain 31337 accepts equivalent mock addresses solely for local tests;
every other chain is rejected. A subsequent native adapter or wiring change
fails closed and requires reviewing and deploying a new Fusion adapter.

`launch(vault, quote, config)` accepts only the vault's own factory, before the
vault is funded, with `vault.launchAdapter()` equal to this adapter. It creates
its own native `LaunchParams` and single-hop SwapX route. It never forwards
caller-supplied arbitrary native or router calldata. The funding token must be
the pool's registered ERC20 quote token. Native currency is accepted only as the
exact factory `nativeLaunchFee()`, separately from the ERC20 purchase budget.

Native v5 starts with **all fixed supply in its locked pool**. The adapter pulls
`quoteBudget`, approves only the pinned native buy adapter, calls the real
`createLaunchAndBuy`, checks the actual acquired balance and clears the
allowance. Its native minimum output is:

```text
maxSupply - seedShares + minCreatorShares
```

All acquired shares go to the vault. The common vault retains `maxSupply -
seedShares` in PoolManager claim custody as unissued inventory and transfers
the remaining acquired shares to the creator. Every share outside that
inventory, including shares held in the AMM and launch-hook rounding balances,
must be collateralized. The quote spent acquiring inventory is **additional**
to the basket's seed collateral. Acquiring nearly all native supply can require
a large quote budget and is not guaranteed to succeed.

`TaxLaunchToken` has no mint or burn function. Fusion issuance and redemption
therefore move fixed-supply inventory. The launch does not support substituting
a pre-existing custom Fusion ERC20 for the native token.

Fusion derives native `creatorSalt` from the unique vault and user salt first.
This prevents another creator from consuming that native namespace through
the shared adapter. `TaxLaunchpadFactoryCore._prepareLaunch` then scopes
`creatorSalt` to its caller, the **FusionClankerAdapter**. Use
`tokenAddressInputs(vault, quote, config)` to obtain the exact token
deployer and init-code hash; mine a salt for:

```text
creatorSalt = keccak256(abi.encode(predictedVault, userSalt))
scopedSalt  = keccak256(abi.encode(adapterAddress, creatorSalt))
token      = CREATE2(tokenDeployer, scopedSalt, initCodeHash)
```

The token address must end in `cccc`. `predictToken` is available as a final
check. Metadata, supply and dividend configuration affect init-code inputs;
mine only after the native launch parameters are final. The Fusion vault also
depends on the user salt, so the planner recomputes its EIP1167 clone address
locally for every candidate, then verifies the final prediction on chain.

## Versioned protocol options

`protocolData` must be exactly `abi.encode(OptionsV5(...))`, ten static ABI words
(320 bytes), in this order:

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | `uint8` | Must be `1` |
| `buyTaxRate` | `uint32` | Total ordinary inclusive native buy fee |
| `sellTaxRate` | `uint32` | Total ordinary inclusive native sell fee |
| `dividendAllocationShare` | `uint32` | Share of the remainder after protocol fees going to native holder dividends |
| `minimumDividendHolding` | `uint256` | Raw 18-decimal native token amount; zero when dividends disabled |
| `expectedConfigVersion` | `uint64` | Factory config revision |
| `expectedQuoteRevision` | `uint64` | Independent revision for the chosen quote token |
| `expectedStartTick` | `int24` | Quote's initial tick in token0 frame |
| `antiSnipeEnabled` | `bool` | Use the native temporary opening surcharge |
| `metadataEditable` | `bool` | Native metadata rights remain bound to the Fusion vault |

Rates and allocation shares use `100_000_000 = 100%`. For example, `2_000_000`
is a 2% total ordinary trading fee and `40_000_000` directs 40% of the
post-protocol remainder to holder dividends. The rest goes to the vault's
creator-revenue slot. A 100% dividend allocation is rejected so that the vault
retains a positive share. Burn and integrator allocations are always zero.
Use `metadataEditable=false`: the vault holds the native rights but exposes no
metadata administration method.

`TaxFeeMath.rates` includes the protocol charge **within** `buyTaxRate` and
`sellTaxRate`; adding it again overcharges. `LaunchResult.buyFeeBps` is the
ordinary buy rate rounded up to whole basis points. It does not include a
temporary anti-sniper surcharge. A retirement transaction whose minimum output
does not tolerate that surcharge will revert until the surcharge declines.
Disable the option if immediate retirement is required.

Quote pricing revisions do not necessarily increment the global factory
configuration revision. This adapter checks both revisions and the expected
initial tick. It also checks the live supply, quote registration/decimals,
tax-policy bounds and minimum dividend holdings.

## Native revenue and dividends

Creator rights, `creatorFeeRecipient`, the single native fee-slot recipient and
that slot's admin are all the Fusion vault. The slot is not marked `isCreator`,
so a native creator-rights transfer cannot implicitly retarget it. Fusion's
vault exposes no arbitrary native administration call.

`pendingRevenue` uses `FeeEscrow.owed(vault, quote)`. `claimRevenue` calls the
official permissionless `claimFor(vault, quote)` and verifies the exact quote
balance increase at the vault. It never pays the caller. Native escrow debt is
keyed by recipient and currency, not by token, so it includes all quote credits
to that unique vault. Zero balances are skipped because the native escrow
reverts on an empty claim. `feeLedger()`, `LaunchResult.vestingEscrow` and
`LaunchResult.distributor` are zero for this venue.

The adapter permits native holder dividends only when the returned tracker is
bound to the native factory, token, quote, hook, escrow and PoolManager. It
also verifies `excludedFromDividends(poolManager)` and
`mandatoryExclusion(poolManager)`. The verified `TaxDividend.initialize`
source contains `_excludeMandatory(address(poolManager));` (line 148 of the
reviewed file). This prevents unissued shares custodied as PoolManager ERC6909
claims from earning holder dividends. The common inventory implementation
must preserve that custody invariant; simply holding unissued ERC20 shares in
the Fusion vault would not preserve it.

`TaxLaunchHook` redirects the dividend allocation to the protocol recipient
when the tracker has zero eligible shares. This can apply to the first native
launch purchase before an eligible holder exists. Such redirected fees do not
become Fusion vault collateral. `TaxDividend.setShare` updates share and debt
accounting without automatically paying a dividend.

Native dividend administration remains part of Clanker's external trust model:
the suite factory/creator-admin can manage dividend exclusions or receivers,
and the native dividend owner has an emergency withdrawal function. Fusion
does not gain control of those platform powers. The launch token itself has
fixed supply and no upgrade, mint, burn, pause or owner power.

## Explicit limits and verification scope

- Ordinary taxes are permanent launch-pool swap fees. v5 has no arbitrary
  transfer tax or Fusion tax-expiry field; this options schema has no such
  fields and rejects unsupported encodings.
- The native pool seeds all supply and locks its liquidity. This adapter
  cannot promise a custom LP allocation, a post-launch LP deposit/withdrawal,
  or the original platform's liquidity-recycling behavior. Those require a
  separate pool design and must not be presented as native v5 parity.
- The source supports the exact quote-to-native-token single-hop route used
  here. Arbitrary funding assets, multi-hop launch routes, burn allocations,
  integrator callbacks and creator allocations outside the bought inventory
  are deliberately not exposed by this version.
- Native `launchConsent` is a bounded STATICCALL with fail-open behavior. It is
  not used for Fusion registration, authorization or accounting.
- Local tests exercise ABI-accurate mocks, adversarial result validation,
  funding, refunds, allowances, revenue attribution and inventory minimums.
  They do **not** simulate actual native AMM execution or prove economically
  sufficient launch funding. A Base RPC was unavailable in this environment;
  no live fork test or deployment is claimed. Before deployment, use a working
  Base RPC to simulate the exact finalized calldata, mined token address,
  factory/quote configuration, native wiring and acquisition amount.

Run the focused adapter checks with `npx hardhat test test/clanker-adapter.js`.

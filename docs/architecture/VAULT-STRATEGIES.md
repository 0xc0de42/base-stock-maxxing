# External vaults for Fusion fees

Research snapshot, 12 December 2026. Scope is the three fee destinations in the
v5 picker. No external position currently backs Fusion shares through these options.

## What a selection settles today

[Fee mechanisms](../../frontend/src/fusion/index/feeMechanisms.ts) labels all
three as previews. [VaultFeePolicy](../../contracts/contracts/vault/VaultFeePolicy.sol)
divides the net fee between accumulation and one creator claim.
[VaultFeeEscrow](../../contracts/contracts/vault/VaultFeeEscrow.sol) credits the
current recipient. Changing the recipient affects future credits only.

For example, with 1 USDC after protocol fees and a 60% accumulation, 10% creator,
30% Avantis selection, 0.60 stays in Fusion and **0.40 goes to a single claim**.
Routing that entire claim into avUSDC would overinvest by 0.10. The intended
strategy share is 30/40 of that claim. The original split cannot be recovered
from the on-chain accumulation percentage alone.

## Avantis (now Veranta) on Base

The [avUSDC vault](https://docs.veranta.xyz/liquidity-providers/veranta-lp-vault-avusdc)
accepts USDC and issues ERC-4626 shares. LPs take trading counterparty risk.
[Buffer-dependent withdrawal charges](https://docs.veranta.xyz/liquidity-providers/risk-management)
make gross asset value an unreliable estimate of exit proceeds.

Read-only calls against the [candidate contract](https://basescan.org/address/0x944766f715b51967e56afde5f0aa76ceacc9e7f9)
on local chain 31337 at block 69,563,229 returned avUSDC, six decimals and
Base USDC as the underlying asset (0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913).
The [address reference](https://web3-ethereum-defi.readthedocs.io/vaults/veranta/index.html)
is independent of the issuer. Confirm the deployment with the issuer before enabling it.

| Fork call | Result |
| --- | --- |
| previewDeposit(1 USDC) | 0.698458 avUSDC |
| convertToAssets(1 avUSDC) | 1.431724 USDC |
| previewRedeem(1 avUSDC) | 1.428153 USDC |

These are independent quotes. The 0.003571 USDC difference per share illustrates
why exit estimates should use previewRedeem and check maxRedeem for the holder.
The local fork includes locally mined blocks. Its height is not a Base block pin.

[VaultSavingsRecipient](../../contracts/contracts/vault/VaultSavingsRecipient.sol)
already supports a beneficiary choosing how much received USDC to invest, a
minimum share output, a deadline and cash recovery of uninvested funds. A
[prior funded fork test](./CLANKER-VAULT.md) exercised the deposit. Escrow
claim and investment are separate actions. The beneficiary owns the avUSDC
and controls its exit. This fits voluntary creator investing. The beneficiary
can also take all the cash, so this cannot enforce an advertised allocation.

## Cross-chain alternatives

| Strategy | Position and exit | Fusion implications |
| --- | --- | --- |
| Hyperliquid HLP | [HyperCore protocol vault](https://hyperliquid.gitbook.io/hyperliquid-docs/hypercore/vaults/protocol-vaults) with four days from the latest deposit to withdrawal. | Fund an account from Base and reconcile [signed vault transfers](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint) or use [HyperEVM CoreWriter](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/interacting-with-hypercore). Frequent deposits can keep resetting the lock for that account. Pause deposits ahead of an exit. |
| Lighter LLP | [Lighter pool shares](https://docs.lighter.xyz/developers/integration-guides/manage-public-pools) use L2 mint and burn actions. [LIT staking](https://docs.lighter.xyz/about-lighter/lit-utility) allows up to 10 USDC per staked LIT. [LLP cooldown](https://docs.lighter.xyz/trading/public-pools) is five minutes on Lighter. | Define who supplies and bears the risk of LIT, check unused capacity before funding, and reconcile shares and withdrawals separately from return transfers to Base. |

Neither remote flow was executed. For both, distinguish funds in transit,
confirmed position, pending exit and USDC returned to Base. A Base transfer
receipt alone cannot prove a remote deposit. Reconcile unresolved operations
before retrying and keep remote delays out of ordinary Fusion redemptions.

## Recommendation

Avantis is the simplest creator-owned fee investment. HLP ranks second by
integration dependencies, with a significant withdrawal constraint. LLP adds
a second asset and capacity management. This ranking assumes direct protocol
access and excludes third-party wrappers.

An enforceable strategy needs an explicit allocation recorded at launch,
separate accounting for creator cash and strategy funds, a rounding rule,
and defined rights over gains, losses and withdrawals. If the intended owners
are Fusion holders, the existing beneficiary flow cannot meet that requirement.
Holder ownership would also require share valuation and redemption rules that
prevent new deposits or exiting holders from taking another holder's proceeds.

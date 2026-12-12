# Vault fee components

`VaultFeePolicy` adapts the inclusive rates, protocol clamp and proportional fee
partition from `protocolRateNumerator`, `rates`, and `splitQuoteFee` in Clanker v5
`TaxFeeMath.sol`. It uses `TaxSuiteConstants`' 1e8 rate scale and 10,000-point
recipient weight scale. The vault launch bounds are 1–10% per side and the
protocol rate is 10% of that rate bounded to 0.5–1% of gross USDC. Within the
collected fee, the protocol receives the floored proportional amount. The creator
gets its floored allocation from the remainder and accumulation receives any
rounding dust when enabled. The inclusive total fee rounds up in USDC units on
both sides. This gives exact-share purchases the same fee as a quote of their
actual gross spend and protects a seller's signed net proceeds floor. It adapts
swap-specific rounding, while omitting launch surcharges and pool accounting.

`VaultFeeEscrow` retains the `owed`, `claimFor`, and `claimTo` signatures and
`Credited` and `Claimed` events from `FeeEscrow.sol`. Each instance is bound to
one vault and one settlement token. `credit` pulls and verifies real settlement
tokens before creating liabilities. It uses no ERC-6909 claims, native currency
sentinel, escrow deposit from other sources, or PoolManager. The protocol
recipient is fixed. The creator admin can change the creator's future recipient.
Claimable balances stay with the recorded beneficiaries independently of slot
changes. Accumulation fees are handled by the vault and never enter the escrow.

The source pins below are from the repository's
[native-source manifest](../../validation/native-source-manifest.json). The
upstream sources declare the MIT license and Solidity 0.8.26. The adaptation
uses this repository's Solidity 0.8.39 target, its existing exact transfer helper,
and OpenZeppelin Contracts 5.6.1 for `Math`, `IERC20`, and the transient guard.
The resulting contracts are independent of Clanker's deployed hook and escrow.

| Base verified source | SHA-256 |
| --- | --- |
| [Hook bundle](https://sourcify.dev/server/v2/contract/8453/0x5E320eA6278107968C119942E57d876c5F922AcC?fields=sources) `src/tax/TaxFeeMath.sol` | `810c1653234afe841a41ab88957151f9217c28d22a2198176d9a9599ded36457` |
| Hook bundle `src/tax/TaxSuiteConstants.sol` | `ac835a9be26bce51ea640f353ba6a8ad687c0517b00b05a222688ce8e7bb8d5d` |
| [Escrow bundle](https://sourcify.dev/server/v2/contract/8453/0x5dd237d1f716C65426CCd2FAe82B95109825FA61?fields=sources) `src/FeeEscrow.sol` | `21a7f81a3038297c77d1af81b578f2d76e64bb6ce9ac55bf30b0dbe7cfa589e4` |

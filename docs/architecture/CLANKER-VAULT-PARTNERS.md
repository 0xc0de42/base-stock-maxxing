# Clanker Vault partner integration

Fusion requests recognition of `ClankerVaultFactory` as a separate basket vault launch type on Base. The factory reports `issuanceModel()` as `clanker-vault` and `executionVersion()` as `5`. The factory registers the vault and its ERC-20 share at the same address. The creator supplies USDC for the first mint, and subsequent issuance and redemption settle in USDC against accounted basket backing. A share launch uses the Fusion factory and has no launch pool. See the [vault architecture](./CLANKER-VAULT.md).

## Factory identity and fee claims

An integration should pin the chain, reviewed factory address, and execution version. It can discover portfolios through `PortfolioCreated` and verify that `isVault(vault)` is true, `vaultOf(share)` equals the vault, and the vault points back to the same factory and settlement token. An approval from Clanker must specify how it registers and indexes this separate factory, who owns the protocol slot, and how integrations distinguish vault shares from tokens issued by the native v5 factory. Native factory lookup and launch events describe pool-based launches. [Clanker v5 contracts](https://github.com/clanker-devco/DOCS/blob/main/references/core-contracts/v5.md)

Fusion's per-vault `feeEscrow()` exposes the native `owed(recipient,currency)`, `claimFor(recipient,currency)`, and `claimTo(currency,destination)` signatures and the `Credited` and `Claimed` event shapes. An indexer should reconcile credits against `FeeCharged` on the vault and use the escrow to verify actual USDC proceeds. `claimFor` can be triggered by anyone and pays the recorded recipient. `claimTo` spends only the caller's credit. The protocol recipient is immutable and the creator admin can designate the recipient of future creator fees. Retained accumulation belongs to the vault's backing. The native escrow is funded by the native hook for v5 trades and continues to serve existing pools. [Verified vault fee provenance](../../contracts/contracts/vault/PROVENANCE.md) · [Native fee claims](https://github.com/clanker-devco/DOCS/blob/main/references/core-contracts/v5.md#feeescrow)

## Existing projects and external strategies

An existing project's authorized Clanker fee slot can designate a `ClankerFeeRecipient` for USDC proceeds. Use a dedicated instance per project and verify the assigned slot and its `CreatorTaxCredited` pool events. The immutable project token is a configuration label. The native ledger aggregates fees by recipient and currency across all pools, so the receiver alone cannot prove which project generated a particular credit. Two independently assigned receivers may forward to a shared treasury or savings strategy.

`claimAndForward()` measures the actual new USDC receipt before forwarding it to the immutable beneficiary. `forwardUnattributed()` forwards any USDC already at the receiver, including direct transfers and earlier permissionless claims. The two paths emit different events. The contract recognizes only its configured USDC currency and performs no currency swaps. A `VaultSavingsRecipient` holds strategy capital separately and sends savings shares to its configured beneficiary. Sending USDC to a Fusion vault address leaves that transfer outside accounted backing. Direct support for multiple projects funding backing requires a versioned, funded entry point on the vault and tests for share pricing and final redemption.

Holder programs such as Revvy are not supported and are not offered in the app.

Official pairing with vault shares is a separate decision with Clanker on quote registration and supported liquidity. The current local demo uses Fusion's factory and its own funded fee claims.

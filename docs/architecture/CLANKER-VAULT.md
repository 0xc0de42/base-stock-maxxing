# Clanker Vault implementation

Fusion's proposed Clanker Vault launch type uses `ClankerVaultFactory` and its
registered `ClankerVault` clones. The factory reports issuance model
`clanker-vault` and execution version `5`. The vault address is also its ERC-20
share address. The creator seeds the vault in USDC and chooses the constituents,
initial amounts and fee terms. Shares mint against funding and burn for USDC
proceeds. The launch does not require a share trading pool.

## Funding, execution and settlement

The factory and each deposit collect a user-approved gross USDC cap, reserve
the fee under that cap, buy the required assets and refund unused USDC. The first
mint uses a denomination of one share per USDC of actual basket purchase cost
after setting aside the seed fee. The accumulation share of that first fee
then becomes additional cash backing for those shares. Later purchases pay for
rounded-up proportional amounts of both the basket and that cash. The separate
`previewCash` read supplements `previewDeposit` and `previewRedeem`.

Redemption liquidates rounded-down proportional constituents and adds the
share's proportional USDC cash. It enforces the user's minimum against the
amount delivered after fees. Unsupported assets, trades beyond their limits,
and inconsistent balance changes fail the complete transaction. Unsolicited
transfers stay outside accounted backing. An approved market executor settles
constituents, and same-factory registered leaf vaults settle directly in USDC.
Each layer charges its own fee. Factories admit at most ten direct constituents
and vaults admit one level of nesting and at most twenty expanded legs.

## Fees and closeout

Deposit and withdrawal rates are fixed independently at launch from 1% to 10%.
The protocol allocation is included in that fee and uses the Clanker v5 clamp.
The remainder splits between a creator claim and retained USDC cash according
to the fixed accumulation weight. The funded escrow keeps protocol and creator
claims separate from the vault. The creator's recipient rotation affects only
future credits. See the [verified Clanker v5 source record](../../contracts/contracts/clanker/PROVENANCE.md).

The final redemption pays its previously accumulated cash as part of gross
proceeds and permanently closes the vault. For this implementation, the portion
of the final transaction's fee that would have accumulated is credited to the
current creator recipient. This uses the existing creator slot as the fallback
instead of giving a closed vault cash. Adopting a different designated fallback
is a product decision for a future launch policy. `previewExitFee` reflects the
actual split for the proposed shares, including a full-supply burn.

Credited accumulation USDC is already part of the backing. The creator can use
`reinvestCash(proportionalShares, maxCash, deadline)` to convert that cash into
the constituent amounts returned by `previewRedeem(proportionalShares)`. This
argument sizes the purchase, and the share supply stays fixed. Constituents,
recipients, and execution routes are fixed by the vault. The cash cap cannot
exceed accounted cash, and any failed leg rolls back the purchase. A nested
constituent applies its normal deposit fee. The creator is responsible for a
current, commercially reasonable cap, as the vault does not check an independent
price. Reinvestment increases constituent units per share and reduces USDC cash
per share. It does not promise an increase in the basket's market value. The
claim ledger and reinvestment are available before official partner registration.

On an isolated Base fork at block 68,001,374, reinvestment spent 0.020021 USDC
and increased an index's USOV holdings from 1,000,000 to 1,004,933.9833 while
keeping its share supply fixed. To prepare the action, read the proposed
constituent amounts with `previewRedeem`, and simulate `reinvestCash` from the
creator address using a live USDC cap and deadline. Verify `CashReinvested` and
read `cashBalance`, `collateralBalance`, and `totalSupply` at the receipt block.

Creators can designate a separate recipient for future escrow credits. Accrued
fees remain with the original recipient. See the [partner integration](./CLANKER-VAULT-PARTNERS.md)
for how a dedicated `ClankerFeeRecipient` forwards assigned USDC. Unsolicited
transfers to a vault remain outside its accounted backing.

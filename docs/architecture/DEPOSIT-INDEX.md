# Deposit-index architecture

An IndexVault is both the basket custodian and its ERC-20 share token. Initial
USDC buys collateral and all initial shares belong to the creator. Subsequent
deposits buy proportional collateral; redemptions burn shares and return backing.
The initial denomination is one share per USDC spent, not an oracle guarantee.
Rounding, maximum spend, minimum received and deadlines constrain execution.
Full redemption closes a vault. Unsolicited donations are excluded from backing.

Committed typed V3/V4 routes support settlement acquisition and redemption.
New portfolios use the existing four-stage wizard and detail slots. A deposit
manifest selects this model; legacy native deployments keep their own operations.
There is no implicit secondary pool, native trading tax, holder-reward program,
accumulation/retirement integration or migration of existing balances.

See [contract architecture](../../contracts/docs/ARCHITECTURE.md),
[routing](ROUTING.md), [frontend integration](../../frontend/docs/LIVE-INTEGRATION.md)
and the [archived refactor evidence](../archive/plans/DEPOSIT_INDEX_REFACTOR.md).

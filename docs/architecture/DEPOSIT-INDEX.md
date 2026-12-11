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

Discovery projects deposit portfolios as NAV per share and total backing in the
settlement token. Its row contract discriminates `deposit-nav` from `native-spot`
and supplies both formatted amounts and explicit optional raw quote units for
sorting. Deposit rows do not synthesize trading price, volume, change or a fixed
supply capitalization; native market statistics retain their existing meaning.

Each index client bounds immutable token and stored-route mark sharing to 512
entries each, keyed by deployment, block number and hash, plus token/route.
Wiring checks retain four block entries; every validation still checks the RPC
network and block hash. Each original host retains four complete snapshots keyed
by deployment, block number/hash and account, sharing concurrent loads. Every
load validates before returning, and checks the canonical hash after reading.
A new head, replacement block, account or deployment uses a distinct snapshot.
Failures, missing backing and missing launch timestamps are not retained as
complete snapshots; unavailable route marks and rejected reads are retried.
Detected canonical hash mismatches clear the client's cached reads, including
in-flight entries, since number-tagged calls may have observed a replacement block.
Cancellation belongs to each subscriber and cannot cancel another subscriber's
shared read. Transaction review, minimum receipt block refreshes and wallet fork
checks remain outside these discovery caches.

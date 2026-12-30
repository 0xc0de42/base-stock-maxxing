# Integration decisions and extension points

## Deployment and ownership

A confirmed deployment selects deposit-index or Clanker Vault issuance. The app
refuses any other deployment. Each market uses its owning factory for
transactions. The active deployment determines how new baskets can be purchased,
and portfolios of its earlier factories keep their original settlement client.

The demo model holds simulated balances and dollar-valued numbers. It is not an
interface for on-chain pools and supplies no live quotes or transactions.

## Read and write contract

`Backend` in `src/fusion/core.ts` has three operations. `loadShell` returns the
verified factory, quote and wallet context without listing markets.
`loadTokenSnapshot` reads one selected portfolio, and tells a portfolio that does
not exist from a read that failed. `resumeTransactions` continues recovery
without asking the wallet for anything.

`IndexClient` in `src/fusion/index/client.ts` prepares launches, deposits and
redemptions. A review binds the account, chain, factory, block and hash, deadline
and exact call. Before each wallet request, the signer, chain, allowance, block
and expiry are checked again and the funded call is simulated.
[Transaction recovery](../../docs/architecture/TRANSACTION-RECOVERY.md) describes
the journal and the receipt checks.

## Assets and valuation

The catalog supplies display candidates only. The frontend reads an added asset's
actual decimals and validates its route on chain. Pool keys are never invented
from index metadata. Values are settlement-token amounts and display marks, not
executable quotes or a USD peg assertion. Missing liquidity or routes stay
unknown. The storage layout and source hashes are documented in
[V4 spot valuation](V4-SPOT-VALUATION.md).

## Clanker token data

The picker reads the [asset load API](../../docs/architecture/UNIFIED-ASSET-DATA.md).
Ponder authenticates launches in the bounded Base window. Fusion lists only
tokens with current two-way route evidence. Exact lookups never widen that
window. Route checks are read-only. Only explicit selection may request
[registration](../../docs/architecture/CLANKER-VAULT-EXECUTION.md#on-demand-registration)
on a capable fork.

Fusion portfolios are discovered from the configured Fusion factory events and registry, never from Clanker.

## User state and server state

Submitted transactions are browser-local and scoped to chain, owning factory and
account. Launch drafts use the configured deployment and wallet scope. Account
switches unmount in-flight UI scopes and cannot apply their completion to another
account.

The Node server holds no signing key. Its routes read deployment configuration,
send bounded reads to the restricted wallet listener and forward identity
requests to Fusion in indexed deployments. Deploy it as a Node
application; a static HTML export cannot serve these endpoints.

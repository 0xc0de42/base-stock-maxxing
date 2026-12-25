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

Only the backend requests `https://www.clanker.world`. The frontend, in the browser and on its server, reads tokens through `/api/v1`. The launch picker gets its rows, order and metadata from [the asset load API](../../docs/architecture/UNIFIED-ASSET-DATA.md). A unit test rejects any use of the Clanker address in frontend runtime code other than a link the visitor can open.

Clanker V2 and later register each launch onchain. V0 and V1 do not, so the backend proves them from the launch transaction. The Clanker answer only locates that receipt. The receipt on the selected chain must still show the known factory, its creation event, the token and the position ID.

Fusion portfolios are discovered from the configured Fusion factory events and registry, never from Clanker.

## User state and server state

Submitted transactions are browser-local and scoped to chain, owning factory and
account. Launch drafts use the configured deployment and wallet scope. Account
switches unmount in-flight UI scopes and cannot apply their completion to another
account.

The Node server holds no signing key. Its routes read deployment configuration,
proxy bounded read RPC and store local identities. Deploy it as a Node
application; a static HTML export cannot serve these endpoints.

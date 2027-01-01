# Unified asset data

The [Fusion API](CATALOG-SERVER.md) serves both versions of
`POST /api/v1/load`, the unversioned Trending query and the standalone
catalog from one [indexed inventory](../../backend/src/indexing/inventory.ts).
The frontend supplies Base source chain 8453 and the configured factory as
the deployment ID. Execution remains bound to a verified 31337 fork. A
request cannot choose a node, factory outside the deployment or arbitrary
execution context.

## Listing and eligibility

| Source | Membership and metrics |
| --- | --- |
| Fusion | Authenticated factory registrations, including configured earlier deployments. The [basket read](../../backend/src/indexing/baskets.ts) projects current holdings, positive-balance holder counts, fees and observed USDC values. Native registrations retain their separate token identity with partial data. |
| Stocks | [Reviewed markets](CATALOG-SERVER.md#coinbase-cstocks) with executor support and fresh two-way checks at the current block. |
| Clanker | [Every indexed launch and the current stored ranking](CLANKER-INDEX.md#listing-and-eligibility). Only launches with current evidence at the verified execution head are selectable. The rest are listed as unavailable. Missing labels fall back to the address. The small route quotes establish eligibility only. |

Merge by chain and lowercase address after checking each source independently.
Registry and issuer metadata take precedence over launch labels. An existing
holding never grants a token catalog membership. The standalone catalog can
report observed raw stock supply. Missing token prices, volume, supply values
and returns remain unavailable. No external token feed fills those fields.

The [spot calculation](../../packages/catalog-domain/src/spotBacking.ts)
uses exact fractions for tracked collateral, retained cash and proportional
child positions at one canonical hash. A complete value and positive supply
are required for NAV per share. Partial backing stays partial. Historical
returns and volume have [independent coverage rules](NESTED-HISTORY.md).
Discover totals exclude child value already counted in the child's own row
and count only outer trades. A verified empty registry can report zero.
A nonempty registry with no usable observations reports absence.

## Query snapshots

[Ordering](../../backend/src/assets/load.ts) applies source, search and
composition filters before counting and pagination. Discover shows Fusion
portfolios. A full address matches exactly. Other searches use trimmed,
case-insensitive literal substrings. Newest compares block, transaction and
log positions with identity as a tie-breaker. Interleaved discovery rotates
the requested queues and emits each identity once. Trending alternates
[ranked Clankers](CLANKER-INDEX.md#trending-discovery) and stocks in ticker order. The remaining verified launches follow the ranked entries, then the other indexed launches.

The unversioned load and Trending endpoints have separate cursor stores.
Initial and refresh requests return up to three 50-row pages. Continuation
returns one page. [Load v2](LOAD-V2-COMPATIBILITY.md) supports bootstrap,
hydration, query, continuation, revision checks, anchor refresh, totals and
ordered address lookup. Lookup returns launch hints only for eligible
requested tokens. Missing addresses never trigger discovery.

Each snapshot store retains up to 32 entries for five minutes in the API
process. Snapshot reuse does not renew expiry. Recheck the current source
eligibility revision before replaying rows, including on hydration. A changed
execution head, loss of eligibility, expiry, eviction or restart can return
409 `STALE_CURSOR`. Request a fresh snapshot. An incomplete enumeration has
an unknown total. A source outage preserves other usable rows and reports
partial coverage. A new query losing every requested source returns
503 `ASSETS_UNAVAILABLE`. See [source refresh](SOURCE-REFRESH.md).

## Transaction and artwork boundaries

The nested picker requests admission evidence for the exact draft at the
verified head. The private reader handles funded simulation and returns
expiring evidence bound to the sender, action and block. Preserve wallet,
allowance, network, deadline, slippage and transaction review checks.
A catalog row cannot authorize a transaction.

Fusion reads supported inline JSON artwork from indexed metadata. Missing
or malformed artwork leaves a valid row visible. Identity uploads use the
[identity handler](../../backend/src/identity.ts) with a 5 MiB body limit,
256-document capacity, atomic publication and SHA-256 verification. The
frontend serves `/api/identity/<sha256>` from the authenticated service.

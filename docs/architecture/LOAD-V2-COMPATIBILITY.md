# Public asset loading and compatibility

Discover, All, Clanker and Fusion open in newest-first order. Stocks opens
in name order. Indexed Trending shows all ranked Clankers in provider order, then alternates
unranked launches with stocks. Selected follows draft order. The v2 bootstrap and interactive reads use the same query keys.
Explicit `interleaved-discovery` queries remain supported for existing clients.

Verified Clanker rows include the saved path in `capabilities.clankerRoute` and
the checked token precision in `capabilities.tokenDecimals` when available.
Release both ends together because the previous browser schema rejects new
fields. Selection is local. Final purchase review fetches up to ten addresses
in one scoped lookup and requires fresh registered paths at the quote block.


`POST /api/v1/load` accepts the existing unversioned request union and the new
`version: 2` union. Both use the configured collection reader. With the
[Clanker index](CLANKER-INDEX.md#indexed-load-requests) enabled, v2 pages
Clanker and All from a pinned database revision. Version 2 supports bootstrap, hydrate, query,
continue, check, refresh and lookup. H0 bootstrap includes three 50-row pages;
server-backed picker destinations include one. Selected remains local and can
request up to ten identities through lookup. A failed lookup or a missing pick
from a degraded provider allows an explicit retry of the original ordered
addresses. Local filtering does not change that request. A successful partial
lookup updates the rows it found while preserving the other draft entries.

Responses carry a server epoch and increasing request sequence. Snapshots bind
the normalized query, deployment and execution context. Each immutable snapshot
has opaque replayable cursors, data and order revisions, and five-minute expiry.
Continue accepts one to three pages. Revision checks update observations without
rewriting snapshot membership. Each check compares the watched rows against the
revision acknowledged by that client for that page. Fetch timestamps alone update
source health with zero row transfers. Reported provider windows that move
only with the fetch clock are compared without their inferred time edges.
Actual measurement times, coverage, launch-based starts and changes to values
remain significant. Changes to values, provenance or freshness
return the affected rows. The server retains up to 64 recent revisions per
snapshot and uses `STALE_CURSOR` for expired baselines. Clients keep the accepted
order until the user chooses to refresh. Refresh selects a page from ordered client anchors.
The process retains at most 32 snapshots and sixteen hydration jobs. Bootstrap
waits at most two seconds for readiness; pending sources can hydrate during the
35-second work deadline. Closing the bootstrap response does not cancel that
work. Each hydration rereads eligibility at its own checkpoint. A dictionary shares rows only within matching scope,
execution and revision; runtime decoding validates references and page chains.

When a continuation fails, the client keeps the loaded rows and a retry action.
A successful metric check can still refresh those rows. It does not count as
a successful continuation. Only an explicit retry or refresh resumes prefetch
after that page failure.

The Discover ticker pins at most ten identities from the start of the accepted
snapshot, independently of the scrolling buffer. A `refresh` with `includeTicker`
can return `tickerRefs` in the same dictionary when an anchor lands beyond page
zero. A `check` can include a separate `ticker` watch with its last acknowledged
revision. This covers up to 50 page addresses and ten ticker addresses in one
request. Both fields are optional and specific to Discover. Upgrade the catalog
before deploying a frontend that sends the optional fields.

A `totals` read returns section 01 of Discover: USDC backing and 24-hour volume over
every registered portfolio, plus the seven largest by direct backing. It covers the
whole registry, not the loaded pages. A portfolio counts only what it holds directly,
so shares it owns in another portfolio are not counted twice. Volume counts the outer
trade only. `complete` is false when a portfolio has no complete USDC value or the
registry is partial. A verified empty registry yields zero. If no values are available for a nonempty registry, totals are absent. The
request is a separate kind, so existing requests and responses are unchanged. An older
catalog answers it with `INVALID_QUERY`, and the page then shows the total as
unavailable. Upgrade the catalog before the frontend.

Node and the same-origin Next proxy bound requests to 16,384 bytes. Version 2
replies are bounded to 8 MB, and the proxy rejects mismatched operation/query/
snapshot responses. The proxy forwards no browser cookies or credentials. The
shared request matching helpers live in catalog-contracts, independently of the
browser client.

The v2 bootstrap and the interactive L2 Trending query now share the same
Clanker and Stocks source list. Deploy matching frontend and backend builds
together because existing clients validate exact bootstrap query bindings.

## Retained entry points

| Entry point | Current consumers and compatibility |
| --- | --- |
| `POST /api/v1/load` | Unified asset data modules and Clanker launch hints; supports unversioned rollback callers and v2 callers concurrently. |
| `POST /api/v1/assets/trending` | Node and Next retain the existing unversioned contract. Picker and provider-trending sort are required. Indexed requests put [provider-ranked Clankers](CLANKER-INDEX.md#trending-discovery) first and mark unverified ones unavailable. Mixed requests alternate the remaining launches with cStocks in ticker order and leave disabled stocks last. The route owns a separate v1 snapshot/cursor namespace, so ordinary load and v2 cursors cannot be reused here. Reads and ranking logic are shared with load. |
| `GET /api/v1/assets` | Documented standalone catalog API and proxy/contract tests; retained. |
| `POST /api/v1/assets/route-check` | Read-only status, including `registration_required`. |
| `POST /api/v1/assets/route-register` | Legacy policy 1 only. Policy 2 uses the [local queue](CLANKER-INDEX.md#local-registration). |

The Next-only `GET /api/assets` was removed. It requested Clanker from the
frontend server, and the page used it only to locate V0/V1 launches. A v2
`lookup` returns `launchHints` only for eligible requested tokens. A lost
eligibility revision invalidates old snapshots with `409 STALE_CURSOR`.

These routes remain available while frontend migration proceeds. Protocol tests
exercise a real Node listener through the Next proxy function with fake collection
fixtures. They do not establish deployed Next/Docker routing or live-provider
latency; those require the integrated deployment gate.

# Public asset loading and compatibility

`POST /api/v1/load` accepts the existing unversioned request union and the new
`version: 2` union. Both versions use the same view filtering and ordering rules
and configured collection reader. Version 2 supports bootstrap, hydrate, query,
continue, check, refresh and lookup. H0 bootstrap includes three 50-row pages;
server-backed picker destinations include one. Selected remains local and can
request up to ten identities through lookup.

Responses carry a server epoch and increasing request sequence. Snapshots bind
the normalized query, deployment and execution context. Each immutable snapshot
has random replayable cursors, data and order revisions, and five-minute expiry.
Continue accepts one to three pages. Revision checks update observations without
rewriting snapshot membership. Refresh selects a page from ordered client anchors.
The process retains at most 32 snapshots and sixteen hydration jobs. Bootstrap
waits at most two seconds for readiness; pending sources can hydrate during the
35-second work deadline. A dictionary shares rows only within matching scope,
execution and revision; runtime decoding validates references and page chains.

Node and the same-origin Next proxy bound requests to 16,384 bytes. Version 2
replies are bounded to 8 MB, and the proxy rejects mismatched operation/query/
snapshot responses. The proxy forwards no browser cookies or credentials. The
shared request matching helpers live in catalog-contracts, independently of the
browser client.

## Retained entry points

| Entry point | Current consumers and compatibility |
| --- | --- |
| `POST /api/v1/load` | Unified asset data modules; supports unversioned rollback callers and v2 callers concurrently. |
| `POST /api/v1/assets/trending` | Node and Next retain the existing unversioned contract. Picker, Clanker-only scope and provider-trending sort are required. Search preserves provider order. The route owns a separate v1 snapshot/cursor namespace, so ordinary load and v2 cursors cannot be reused here. Reads and ranking logic are shared with load. |
| `GET /api/assets` | Legacy catalog client, native launch hints and `scripts/demo/mint-ranked-portfolios.mts`; retained without response changes. |
| `GET /api/v1/assets` | Documented standalone catalog API and proxy/contract tests; retained. |
| `POST /api/bankr/prepare` | Existing typed Bankr native-launch rejection and regression coverage; retained. Bankr discovery/positions/exits are separate capabilities. |

These routes remain available while frontend migration proceeds. Protocol tests
exercise a real Node listener through the Next proxy function with fake collection
fixtures. They do not establish deployed Next/Docker routing or live-provider
latency; those require the integrated deployment gate.

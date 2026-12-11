# Catalog HTTP server

The catalog runs in a dedicated TypeScript Node.js process under `backend/src/`.
The built-in HTTP server owns `/api/v1/assets` and `/api/v1/health`. Aggregation,
provider transport, caches and cursor checkpoints live only in this process.
`packages/catalog-domain/src/` contains pure provider identity checks and Base
Clanker deployment metadata shared with legacy venue adapters; it does not import
frontend code. Shared response contracts remain in `packages/catalog-contracts`.

The browser still requests same-origin `/api/v1/assets`. Next routes forward to
`CATALOG_BACKEND_URL` (default `http://127.0.0.1:3001`, or `CATALOG_PORT` locally).
The proxy forwards only the query and an Accept header, rejects redirects, enforces
a 45-second deadline and two-megabyte response limit, validates catalog responses,
and translates unavailable/malformed backend responses to 503 `CATALOG_UNAVAILABLE`.
Legacy API routes, wallet flows, RPC proxy and metadata remain in Next unchanged.

`npm run dev` supervises both processes; `npm run build` builds the backend bundle
and Next; `npm run start` supervises both production processes. Backend-only commands
are `dev:backend`, `build:backend`, `start:backend`, and `typecheck:backend`. Dependencies
are installed through the existing root setup, with no separate backend install.
`CATALOG_PORT` defaults to 3001 and `CATALOG_HOST` to loopback. Ports must differ from
the frontend and fork ports. Standalone backend commands receive exported environment
variables; the root workflow also loads the root `.env`.

Compose adds a separate `backend` service sharing the existing Anvil network namespace.
It does not publish another host port or mount/change the fork/deployment volumes.
Frontend startup waits for backend health, and its server-side proxy uses loopback in
that namespace. Rebuild/recreate backend and frontend without replacing Anvil or
rerunning bootstrap/populate to retain the current seeded state. The backend can be
restarted independently, though its process-local cursors become stale.

`GET /api/v1/health` reports process readiness and catalog protocol version 1 without
contacting providers. The Next health endpoint proxies this readiness. Both endpoints
disable downstream HTTP caches. Unsupported methods return 405; unknown backend
paths return 404. Unexpected defects are logged at the Node request boundary and
return a generic 500; expected provider/input failures retain the shared contract.
On termination, the server stops accepting requests and closes remaining connections
after five seconds. Root supervision terminates the sibling process if either exits.

## Request and ordering

| Parameter | Default | Contract |
| --- | --- | --- |
| `q` | empty | Trimmed search, up to 200 characters; case-insensitive substring of name, symbol, address, or stock category |
| `sources` | `clanker,bankr,stocks` | Comma-separated unique nonempty subset; normalized to Clanker, Bankr, Stocks order |
| `sort` | `interleaved-discovery` | `provider-ranking`, `newest`, or `interleaved-discovery` |
| `limit` | 20 | Integer 1–100 |
| `cursor` | absent | Opaque continuation, up to 4096 characters |

Unknown/repeated parameters, duplicate sources and unsupported sort values return
400 `INVALID_QUERY`. Provider ranking requires one source: Clanker trending rank,
Bankr launch order or stock component order. Blended discovery rotates the source
order across small pages and interleaves each source's fetched rows. Newest orders
available candidates by reported launch time, placing unknown times last. Neither
newest nor discovery promises a market-wide ranking: coverage is limited to the
requested public feeds and fetched windows. Stocks have no launch timestamp in the
current adapter. A sorted feed is not a portfolio registry.

The adapter fetches batches of at most 20 launch rows and at most 5,000 stock rows.
The server checks matching itself and scans up to four provider pages when a batch
has no matching, unseen rows. A non-exhausted bounded scan reports a source failure,
not a successful no-match result. A response may contain fewer rows than `limit`;
follow `nextCursor` until absent. Source `complete` means this source read succeeded,
not that the entire upstream universe was downloaded. `nextCursor` describes more
work. Provider `partial`/`incomplete` flags and malformed pages are failed coverage,
never a fabricated complete result.

Rows merge by source chain and lowercase address, never symbol. For duplicates in
the loaded window Clanker, Bankr, then Stocks priority owns identity/presentation and each
available metric; lower-priority sources fill unavailable metrics and add provenance.
Each metric retains its own source and timestamps. Already-emitted identities are
suppressed on later pages. Late provider duplicates do not rewrite earlier pages.

## Continuations and bounds

Random server-held cursor IDs bind normalized search, sources, sort and page size.
Immutable checkpoints retain every unconsumed row, source continuation, visited
continuation and emitted identity; no merged overflow is dropped. Reusing a cursor
replays its page during its response-cache TTL and otherwise reads from the same
checkpoint. Changed bindings, expired/evicted/restarted checkpoints and traversal
limits return 409 `STALE_CURSOR`; clients should start a fresh search.

An outgoing cursor requires buffered rows or a viable provider continuation. A
failed source alone cannot sustain pagination; exhausted healthy sources plus an
unavailable source terminate with partial coverage, even when the page is empty.
Refresh starts a new read and can recover that source. The bounded matching scan
may continue when it advances through valid upstream cursors without matches.

Before reusing a response, the server validates its outgoing checkpoint's existence,
binding and lifetime. If that checkpoint has been evicted or expired, the page is
regenerated. If regeneration fails for every source, the five-minute stale fallback
preserves rows, observation timestamps and original coverage but removes the dead
cursor. Its cached freshness and current failures still require refresh for recovery.

The process retains at most 64 checkpoints for five minutes, 128 response pages,
128 provider bodies and 24 in-flight provider URLs. At most eight distinct catalog
queries run simultaneously; excess queries return 429 with a one-second retry
time. Identical queries and provider URLs coalesce. Sessions permit at most 10,000
emitted identities or 500 provider continuations per source; reaching that bound
keeps an opaque continuation whose next read returns `STALE_CURSOR`, rather than
silently presenting a truncated feed as exhausted. Checkpoints are process-local:
multiple replicas require sticky routing or a future shared checkpoint store.

Snapshot IDs hash the normalized request including cursor. Revisions increase
within the process. There is no WebSocket upgrade server in this slice: a future
subscription service must own durable revisions, upgrades and reconnect history;
the standalone HTTP listener reserves a viable future upgrade boundary, but no WebSocket
endpoint or reconnect implementation exists yet.

## Freshness and failures

A successful page is reused for ten seconds. After refresh failure from every
requested source, its exact query/page cache remains usable for five minutes from
its original storage time. The cached response preserves the original rows,
observation contexts and source coverage, reports all current failures separately,
and never extends the cache's lifetime on failure. Mixed success/failure returns
200 partial even when successful sources found no matches; all failed without a
usable page returns 503 `CATALOG_UNAVAILABLE`. Healthy empty reads return 200 complete.

Provider requests use fixed public origins, omitted credentials, rejected redirects,
ten-second timeouts and a two-megabyte body cap. HTTP caching honors `no-store`,
`no-cache`, `private`, `max-age` and `Age`, capped at sixty seconds with a ten-second
default. This provider-body policy is separate from the ten-second application
snapshot policy. Retry-After seconds/dates become absolute retry timestamps and
pause that source until the advertised time. There are no automatic retries of
failed network requests; the maximum four-page matching scan is pagination, not
retry. Transport logs record source, outcome, cache/coalescing state, latency and
age without request search terms or payloads.

Clanker identity validation reuses the existing Base deployment/type checks.
Structurally valid unsupported factory/type rows are skipped while retaining admitted
rows and the upstream continuation; malformed identities or market data fail the page.
Provider-reported `marketCap` (Clanker) and `marketCapUsd` (Bankr) become the explicit
`supplyValueUsd` USD observation, including legitimate zero and measurement freshness.
This is reported supply valuation, not a claim of circulating market capitalization.
Bankr and stock adapters reuse their existing admission-independent identity
checks. Market mapping operates on validated unknown payloads, preserves zero
price/volume, and treats Bankr's null-price/null-cap zero-volume sentinel as missing.
A missing metric is unavailable. Stock depth is not liquidity or volume. No raw
supply is invented. Clanker measurement timestamps remain distinct from fetch
times, and observations older than two minutes are marked stale. Bankr has no
reported measurement time. Cached provider bodies retain their original fetch
time. Reported 24-hour statistics carry unknown historical completeness, or partial
coverage beginning at a known recent launch; they never claim a verified full
historical interval. No on-chain reads, fork observations, block cache or transaction
capabilities are introduced here.

Identity and market values currently share one provider payload cache because the
public endpoints return them together. A separate long-lived static identity cache
would not avoid these fetches; detail/on-chain enrichment can introduce that cache
when it has an independent read path. The tests exercise fixed provider payloads
and handler/shared decoder round trips, with no live-provider dependency.

The compatibility frontend catalog hook polls every 30 seconds while the document is visible;
its optional third argument configures the interval (minimum one second). Hiding
the tab clears the timer, and returning starts a fresh interval. Polling skips
an active initial read, pagination, or refresh. It replays a new cursor chain to
the previously loaded page count, sequentially, then swaps all pages atomically.
Rows and coverage remain visible during the replay. A failure retains the entire
previous chain and exposes a refresh failure; a genuinely exhausted new chain may
contain fewer rows. Explicit refresh starts over at page one. Scope changes and
unmount abort pending reads and invalidate late responses and continuation work.

The unified H0/L2 asset data modules use the newer
[load-v2 protocol](LOAD-V2-COMPATIBILITY.md) and
[independent source refresh policy](SOURCE-REFRESH.md). Their persistent catalogs,
revision checks and buffered pages replace this compatibility hook's page replay
for those screens. The compatibility API and hook remain available to existing callers.

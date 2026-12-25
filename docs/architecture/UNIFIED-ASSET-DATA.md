# Unified asset data v1

The new `POST /api/v1/load` contract is independent of the existing catalog v1
contract. Legacy catalog callers retain their existing meanings during rollout.
The [cStocks snapshot](CATALOG-SERVER.md#coinbase-cstocks) supplies stock identities.
Prices and historical returns remain unavailable where
no market observation exists. A valid reported zero volume remains a value.

Identity uses source chain plus address. Only configured deployments resolve
execution context; browser requests cannot select arbitrary forks or RPC URLs.
Fusion identity requires registry verification. Provenance never grants execution
capability. Capability verification is deployment/block scoped, and funding and
redemption guards still run before transaction submission.

## Metric selection and freshness

Select eligible observations by measured time (when present), then fetched time,
then the priority below, then source name. Never replace a complete eligible
observation with a partial observation merely because it was fetched later.
Fetch time remains separate from measurement time. Thresholds below label stale
observations; caching never rewrites their timestamps.

| Metric | Eligible sources in priority order | Freshness threshold | Basis |
| --- | --- | --- | --- |
| Token market price | Clanker | 60 seconds | Provider-reported USD market price |
| Stock-token price | DEX Screener for 41 direct Aero CL10 pools | 60 seconds | USD price per cStock |
| Fusion deposit unit value | Consistent-block registry/collateral valuation | Valuation interval + 20 seconds (80 seconds default) | Complete USDC NAV per share |
| Returns | Compatible primary-value history, Clanker and cStock provider claims | 60 seconds | Requested windows with explicit actual coverage |
| Supply value | Clanker, cStock and Fusion calculations | 60 seconds market, valuation interval + 20 seconds Fusion | Provider unknown supply, verified cStock supply or Fusion total raw shares |
| Volume 24h | Clanker, cStock pool | 60 seconds | Reported USD trading volume and venue scope |
| Holders | Clanker where reported; otherwise unavailable | 5 minutes | Positive-balance addresses only |
| Backing | Fusion consistent-block collateral valuation | Valuation interval + 20 seconds | USDC, complete or explicitly partial |
| Backing 7d | Retained complete Fusion backing history | 30 seconds latest sample | Same deployment, currency and valuation method |
| Identity and creator metadata | Verified Fusion registry, Stocks directory, Clanker | Stocks use the bundled snapshot date. Other sources use 5 minutes | Preserve reported creator role |

Fusion calculated supply valuation uses ERC-20 `totalSupply` as a decimal raw
string with share decimals, at the same number/hash as collateral reads. Multiply
raw shares by exact NAV/share using rational or fixed-point arithmetic. Zero
shares make NAV unavailable; zero backing with positive shares yields zero NAV.
Incomplete backing cannot yield complete NAV or calculated complete supply value.
Provider supply valuation remains `provider-reported-unknown-supply` unless its
supply measure is verified. USD and USDC are separate currencies. Conversion
requires an explicit observation and cannot be assumed at parity.

Returns are percentage points `(end / start - 1) * 100` with positive start and
compatible basis/method/currency. A missing starting sample yields
`insufficient-history`; zero starting backing yields `zero-starting-value`.
Seven-day total backing change includes deposits/withdrawals. A 100 to 120 change
is 20 percent regardless of cash flows. It requires complete seven-day coverage.

## Query snapshots

`initial` and `refresh` carry `{ view, scope, filters, sort }`; `continue` carries
snapshot ID and opaque cursor. Views are `discover` and `picker`. Scope contains
chain ID and configured deployment ID. Only Discover exposes vault columns.
Snapshots retain a shared data revision across distinct view queries and freeze
both order and observations. The fixed page size is 50 and initial buffer is at
most three pages. Every page has its own replay cursor. Continuation returns one
page; refresh creates a new snapshot. No request supplies page size.

Supported initial sorts are deterministic interleaving, newest, and name. Metric
sorts are deliberately not advertised until collection completeness and currency
comparability are established. Enumeration completeness is separate from source
health and snapshot exhaustion. Unknown totals use `Option.none`. Empty successful
collections are distinct from unavailable collections. Server storage limits and
refresh policy must remain bounded; runtime configuration is documented with the
load service implementation.

The contracts live in `packages/catalog-contracts/src/asset.ts` and `load.ts`.
All inputs enter as unknown and `decodeAsset*` returns the existing typed Result.
The rollout is opt-in until Claude wires and verifies both components; public
legacy catalog access remains supported throughout this period.

## HTTP load snapshots and query policy

`createCatalogServer()` installs both the retained catalog GET endpoint and
`POST /api/v1/load`, with the configured backend collection reader as the default.
The same-origin Next load route forwards validated JSON without cookies or browser
credentials. Both adapters bound request bodies at 16 KiB before JSON decoding;
the proxy bounds responses at 8 MB and its upstream deadline at 45 seconds.

Load snapshots are process-local, with at most 32 snapshots and 20,000 rows per
snapshot, expiring five minutes after creation. Capacity eviction removes the
oldest snapshot. Restart, expiry and eviction return `STALE_CURSOR`; callers must
start a new query. Multiple backend replicas require sticky routing or a shared
snapshot store before rollout. Random page cursors are resolved only within their
own snapshot and replay immutable cloned observations. Initial/refresh responses
contain up to three 50-row pages; continuation returns exactly one page. Refresh
always creates a new snapshot, while the collection cache may preserve the shared
data revision across Discover and picker queries.

Search, source filtering and Discover's verified Fusion classification filter run
before sorting and pagination. Name sorting is case insensitive. Newest compares
Fusion registrations by descending canonical block, transaction and log index.
The scanner uses the timestamp of the already verified block header when sorting
against provider assets. Missing dates sort last and identity breaks ties.
Registration order survives valuation refreshes. Discovery rotates
Fusion, Clanker and Stocks queues, skipping already emitted identities and
exhausted queues. Stocks alone defaults to case-insensitive ticker order
with address as the tie-breaker. Sort order describes the bounded materialized collection;
partial enumeration is never represented as a complete upstream ordering. No
metric sorts are advertised. Total is unknown if requested sources are incomplete
or unavailable. Pagination exhausts the materialized snapshot even if upstream
enumeration is partial; failed sources cannot create empty continuation loops.
Usable rows survive another source's outage; an empty query with every requested
source unavailable returns `ASSETS_UNAVAILABLE` rather than a successful empty set.

## Collection and deposit registry adapter

A backend process configures at most eight deployment collections. Materialization
is coalesced independently per deployment and source. Fusion caches last five
seconds; external slices last thirty seconds. Observation timestamps are preserved.
Registration and valuation progress separately; see [source refresh policy](SOURCE-REFRESH.md). Each external source enumerates at most 16 upstream pages in one
refresh (20 provider rows/page; the curated Stocks source has a separate 136-row
bound). Remaining pages produce `partial` enumeration. The two external sources
refresh independently. Failed reads preserve other sources' data. No unbounded retry loop runs inside a request. Revisions hash the
normalized observations, scope and source health, independently of view queries.

The deposit reader validates factory model/version/wiring and every admitted
vault, reads supply and backing at a single block number, then confirms its hash.
It incrementally enumerates up to 64 log windows of up to 2,000 blocks per pass
and retains all canonical registrations. The [registry scanner](SOURCE-REFRESH.md#bounds-and-canonicality)
persists verified windows when the indexed catalog is enabled. Unscanned ranges
remain explicitly partial until later passes advance the checkpoint. Nested registered deposit backing is
valued recursively to depth ten; cycles and missing prices leave constituent
valuation absent, and partial backing never produces NAV. Stored V3/V4 spot
routes mark collateral using bigint ratios; provider USD marks never substitute
for USDC backing. This is a spot valuation, not a transaction quote. Execution
capabilities remain unverified until transaction review validates current routes.

Backend Docker configuration mounts the same read-only `/demo` manifest volume
and passes `FUSION_DEPLOYMENT_FILE` and `RPC_URL` used by the frontend.
For direct startup, the default manifest is `frontend/config/deployment.json`;
set an absolute `FUSION_DEPLOYMENT_FILE` to override. RPC precedence is
`RPC_URL`, `BASE_RPC_URL`, then the public Base endpoint. Runtime fork
chain 31337 retains canonical Base identity 8453 and a separate execution context
bound to the configured deployment block hash. There are no wallet-dependent
public reads. The deployment ID is the lowercase configured factory address.

History retention and holder indexing are not supplied by this adapter. Fusion
returns and seven-day backing change explicitly report `insufficient-history`;
unintegrated holder and trading-volume sources report `integration-missing`.

### Collection request budgets

Requested sources start concurrently; independent source caches permit a
Fusion-only response while external reads are still pending. A 20-second cooperative
scan budget stops new pages and registry work; a 35-second collection deadline
returns completed sources even if another adapter has not settled. Provider and
RPC transports retain their 10-second per-request limits. Already-issued RPCs
may finish after the deadline, but budget checks prevent another scan stage.
Deposit registry valuation uses four workers, depth at most ten, and at most
20,000 completed memo entries. Completed-only nested memoization avoids promise
cycles between workers. Partial scans retain completed rows and unknown totals.
A final canonical hash check still gates publication of registry observations.

## Native registry read path

The active deployment decoder accepts a deposit deployment, a native Clanker
manifest, a Clanker Vault deployment, or a configured native bundle.
Bundle members remain explicit approved registries for constituent
provenance. Legacy receipt/block deployment-start metadata remains supported.

Native discovery reads `PortfolioLaunched` and verifies both registry mappings,
factory implementation/adapter/executor/quote/cap, manager/guard/inventory/venue,
and each funded vault's token, creator, supply invariant and immutable wiring.
The [registry scan limits](SOURCE-REFRESH.md#bounds-and-canonicality) are the same
as for deposits. Truncated scans and invalid candidates report partial enumeration. Reads honor
the collection abort budget and use one block, rechecking its hash before publish.
Cached Fusion observations are also checked against canonical block hashes before
reuse. No account or wallet balance is required.

Native unit value is the native pool spot mark in USDC. Backing NAV is a separate
alternative observation using outstanding shares; spot supply valuation explicitly
uses the ERC20 total supply at that block. Holder backing includes accumulated and
retirement cash plus their pending revenue splits, excluding creator revenue and
unclaimed external fees. Nested registered portfolios use complete backing and
outstanding raw shares, with cycle detection and at most four nested edges.
Missing marks preserve partial backing and suppress complete NAV.

Stored V3/V4 routes and registered-pool fallbacks use the extracted shared read
adapters in `packages/fusion-read`. Registered Clanker V0–V5 and
reviewed stock routes retain their provenance checks; these observations confer
no execution capability. V0/V1 receipt locators come from a bounded public-index
lookup and are independently verified against on-chain receipts. Frontend wallet
readers reuse these shared adapters through nonvisual wrappers. No backend module
imports frontend runtime code. Only the backend requests Clanker. The frontend
reads a V0/V1 locator from the `launchHints` of an exact v2 `lookup` and still
checks the launch receipt on the selected chain. An unhealthy Clanker source is
a retryable lookup failure, never proof that a token has no launch. History, holder indexing and unsupported/missing
pool marks remain explicitly unavailable.

### Outage retention and canonical cache validation

Successful provider pages are retained separately from merged collections for up
to five minutes: at most three sources per each of eight configured deployments,
5,000 candidates per source. Failed refreshes merge retained observations with
completed new pages, preserve the original value/context timestamps, label the
fallback stale and source enumeration partial, and never extend retention on a
failure. Canonical identity and metric-selection rules still resolve duplicates.

Configured collection cache hits validate the RPC network, fork origin and every
Fusion metric block hash before returning. Validation failure invalidates and
rebuilds the collection; orphaned observations cannot become fallback data.
Fusion read failures may retain the prior five-minute observation only when its
canonical validation succeeds, and never after a BLOCK_REPLACED failure. Frozen
load snapshots retain their documented replay semantics; transaction validation
remains independent.

### Wallet shell and scoped action reads

Unified tables use the backend load contract. The frontend host separately exposes
`loadShell(account?, signal?)` for verified factory, quote and wallet context without
registry enumeration, and `loadTokenSnapshot(identity, account?, signal?)` for one
selected portfolio. Both return the common typed Result; absence from a verified
registry is `NOT_FOUND`, distinct from `READ_FAILED`. Combined hosts probe another
configured factory only on `NOT_FOUND`; they never invoke aggregate `load` as an
outage fallback. Canonical Base token identities are accepted on configured local
forks while RPC and signer checks remain bound to the execution chain.

Native detail resolves `vaultOf(token)` and verifies the existing vault binding
before exposing transaction fields. Its valuation reads only constituent
dependencies, bounded to four nested edges and 64 token probes, using shared spot
primitives and existing recursive backing rules. Unknown registration or failed
child reads leave backing incomplete; no secondary share mark replaces unresolved
registered backing. Deposit detail uses the validated index market reader. Detail
snapshots remain read context: existing transaction preparation, approval, account,
network and final-review safeguards remain authoritative.

### Fusion artwork

Registry readers read deposit `metadataURI` or native token `contractURI`
at the same block as the row. Missing metadata does not
discard otherwise valid backing observations. Inline JSON metadata is limited to
256 KiB. The image contract accepts credential-free HTTP(S) references (4096
characters), raster PNG/JPEG/GIF/WebP data URLs (5 MiB), and the exact bundled
`/demo-images/<sha256>.<png|jpg|gif|webp>` path. Relative artwork is emitted only for
the local fork and resolves against the viewing frontend. IPFS image references
are normalized to the existing ipfs.io gateway; the backend does not fetch images.

The backend never fetches arbitrary remote metadata. Fork identities stored by
the frontend can be read from disk only when `FUSION_IDENTITY_ORIGIN` and
`FUSION_IDENTITY_DIRECTORY` explicitly identify that frontend and its
`.fusion-metadata` directory. Only that origin's `/api/identity/<sha256>` URI is
accepted, with no credentials, query, or fragment. File reads stop at 5 MiB plus
one byte. Unsupported/missing/malformed identities yield absent artwork.

Both demo launchers configure the frontend metadata directory for the backend.
Compose shares the `demo-metadata` volume read-only with the backend; the native
launcher uses `frontend/.fusion-metadata`. Both services share the canonical metadata origin
`FUSION_IDENTITY_ORIGIN`, defaulting to `http://127.0.0.1:<DEMO_APP_PORT>`.
Uploads issue this origin even when the browser uses a different hostname, such
as `localhost`. The setting must be an HTTP(S) origin without credentials, path,
query, or fragment. Outside the demo launchers, an unset frontend setting falls
back to the request origin; invalid configured values fail the upload. Request
same-origin validation remains based on the actual request origin.
Origins are not aliases: metadata created under a different origin remains
unsupported until the backend is configured for that origin.

Each deployment reader caches at most 128 metadata results for 60 seconds, keyed
by the exact metadata URI within its chain-scoped reader. Metadata keys over
8192 characters and resolved images over 64 KiB are not retained. Native metadata
getters are reread on valuation passes so URI changes invalidate artwork.

## Trending asset endpoint

The L2 picker uses `POST /api/v1/load` v2. Its Trending destination requests
`picker`, `provider-trending` and `["clanker", "stocks"]`. The backend applies
the search before pagination. It preserves the first occurrence of each ranked
Clanker address and alternates one Clanker row with one cStock in ticker order.
Shared addresses take their Clanker slot once, with issuer identity metadata.
Remaining rows from either source fill the tail. Stocks have no implied
performance rank. If one source fails, the other stays usable with partial
coverage. The default Stocks query contains only `stocks`.

Snapshot replay preserves order and revisions signal membership or ranking
changes. Initial v2 picker reads return one 50-row page, followed by up to
three pages of lookahead. The separate unversioned
`POST /api/v1/assets/trending` endpoint accepts either the mixed query or
the original Clanker-only query. It retains its own cursor namespace and
three-page initial buffer. Other source combinations are rejected for
provider trending. The optional legacy picker keeps its older blended
discovery order and reads cStock identities through the catalog backend.

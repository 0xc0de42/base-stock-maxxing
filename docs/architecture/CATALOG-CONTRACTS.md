# Catalog contract boundary

`@fusion/catalog-contracts` is the first catalog contract slice. It lives in
[packages/catalog-contracts](../../packages/catalog-contracts/package.json), separate
from the Solidity project. Root `npm ci` installs its workspace dependency; the
frontend declares a local package dependency. The package exports TypeScript source
for the repository's TSX tooling and Next.js bundler. It has one runtime dependency,
Zod, and no server, React, Next.js or wallet imports. Docker copies the package before
installing dependencies. Plain Node consumers must use the repository TypeScript
loader or compile/bundle the source.

## Validation and ownership

Schemas are the source of truth; `CatalogRow`, `CatalogQuery`, `CatalogPage`,
`CatalogSnapshot`, and HTTP/stream types are inferred from them. Use
`decodeCatalogResponse` on `{ status: response.status, body: unknownJson }` at HTTP
boundaries; use `decodeCatalogSnapshot` when validating a snapshot alone. Both return
`Result` with a stable `INVALID_CONTRACT` error and field paths. The frontend HTTP adapter translates JSON parsing and network failures into typed errors. Unknown keys,
malformed addresses, missing fields, invalid discriminators and out-of-range values
are rejected. Validation errors omit rejected payload values.

[Result and Option](../../packages/catalog-contracts/src/result.ts) own the common
application representation: `{ kind: "ok", value }` / `{ kind: "error", error }` and
`{ kind: "some", value }` / `{ kind: "none" }`. Meaningful absence is explicit on the
wire too. The old basket eligibility module's local `Result` names a different domain
union and is not the common failure representation. No unrelated legacy callers are
migrated in this slice.

## Identity and observations

Catalog identity always contains the source chain ID and token address. Addresses
are validated hex identifiers; casing is retained, so compare canonical lower-case
addresses together with chain ID. Addresses are not checksum-validated. A fork
execution context separately identifies its local chain, instance, source chain,
and pinned source block number/hash. The fork cannot replace source identity. Raw
supply currency must match the catalog asset.

Every metric is available, stale, unavailable, or inapplicable. Available/stale
observations carry units, provider source, provider measurement time (an Option),
fetch time, and optional observed block number/hash. Stale observations add an
absolute `staleSinceMs`; callers derive age against their current time. Missing
provider measurement time never becomes fetch time. Cache freshness is separate
from metric freshness: a cached response retains every original metric timestamp.

All `*Ms` fields are nonnegative safe-integer Unix milliseconds. Block numbers,
revisions, and raw token amounts are canonical unsigned decimal strings bounded by
uint256; amounts additionally carry decimals and currency identity. Prices/volumes
are finite nonnegative approximate USD numbers, not exact settlement amounts.
Returns use **percentage points** (`1.5` means 1.5%), and may be negative. Windowed
volume and return observations include their actual start/end and complete, partial,
or unknown coverage. A zero is a valid value. Fee metrics are not in this slice;
future fees must explicitly specify their unit rather than reuse return units.

## Query and HTTP outcomes

Query search is bounded to 200 characters, sources to a nonempty unique subset of
Clanker/Bankr/Stocks, page size to 1–100, and cursor to 1–4096 characters or none.
Cursors are opaque; the future backend must bind them to the query, source
continuations and sort. The contract distinguishes provider ranking, newest, and
interleaved discovery; it does not imply comparable cross-provider ranking scores.
Coverage describes whether each requested source completed its search, not global
market coverage. The server must enforce that rows actually match the query and
sorting policy. Catalog rows convey provider candidates, not verified portfolios.

| Outcome | Envelope | Read state |
| --- | --- | --- |
| Every source succeeds, populated | 200, complete | ready |
| Every source succeeds, zero matches | 200, complete | empty |
| At least one succeeds and another fails, including zero matches | 200, partial | partial |
| Every source fails, usable cached page | 200, cached | cached |
| Every source fails, no usable cache | 503, CATALOG_UNAVAILABLE | failed |

Pages must describe each requested source once. A partial page requires both
successful and failed sources. Cached pages retain their original source coverage
and record all current source failures separately, with optional retry timestamps.
The producer decides usability of cached data; these schemas do not invent a TTL.
`CATALOG_UNAVAILABLE` includes a nonempty unique list of failed sources; the handler
must compare that list against its request. Other typed errors are INVALID_QUERY
(400), STALE_CURSOR (409), and RATE_LIMITED (429). Source warnings use stable codes
and optional absolute retry times; provider diagnostics and credentials stay private.

## Snapshots and streams

A snapshot has protocol version 1, resource `catalog`, a stream identity and uint256
revision. The producer must scope stream IDs to the normalized query, execution
context and page/cursor. Revisions are monotonic within that stream. Stream messages
reuse the identical snapshot schema for an initial snapshot or atomic replacement;
replacement carries the expected previous revision. Reset messages carry a stream
ID, revision and `history-discarded` reason. These are contract definitions only;
there is no subscriber or backend stream implementation yet.

The future subscriber must reject other stream IDs, ignore duplicate/older revisions,
and apply replacement only when its previous revision matches the current revision
and its new revision increases. A gap or reset discards subscription history and
fetches a new HTTP snapshot. `INCOMPATIBLE_VERSION` requires stopping application
of updates and surfacing a client upgrade/reload requirement; it must never be
silently decoded as version 1. Malformed version-1 messages return INVALID_CONTRACT.

## Claude Code integration handoff

Import row/page/snapshot types, `CatalogReadState`, `CatalogHookValue`, `UseCatalog`,
and `CatalogClient` from the package, or the frontend
[shared contract boundary](../../frontend/src/fusion/catalog/shared-contract.ts).
`UseCatalog` is `(query: CatalogQuery) => CatalogHookValue`. The implemented
[useCatalog](../../frontend/src/fusion/catalog/useCatalog.ts) additionally accepts an
optional wallet/network `scopeKey` and returns `rows` and `pages` alongside `state`,
`refresh()` and `loadNextPage()`. Its same-origin client makes one
`/api/v1/assets` request per page, validates status/body and request binding, accepts
an AbortSignal and returns typed Result failures. Invalid JSON is INVALID_CONTRACT;
transport failures are NETWORK_ERROR; cancellation is CANCELLED.

Loading has no data. Ready, empty, partial, cached and refreshing carry a snapshot.
Failed has an error without usable data; refresh-failed retains the last usable
snapshot with its error. `catalogSettledState` classifies a validated snapshot;
partial-empty must remain partial, and cached-empty must remain cached. The store preserves
last usable rows on refresh failure, cancels superseded searches and discards old
responses using a request generation. A wallet/network scope change resets the
store, including when the query text is unchanged. Unmount cancels the active read.

`rows` accumulates pages in server order, deduplicated by source chain and lowercase
address. First occurrence owns rank/observations; repeated identities may enrich
provenance. `pages` keeps the original validated snapshots: accumulated rows are
never written into an oversized wire page. Earlier partial/cached pages continue
to determine settled status until refresh replaces the collection; `state.snapshot`
may therefore be a representative degraded page. Use the last `pages` entry for
pagination. Refresh starts at the first page and replaces all rows on success;
STALE_CURSOR automatically attempts one first-page recovery, retaining rows if that
read fails. Loading another page is suppressed while a request is active.
Repeated opaque continuations (including multi-page cycles) fail with
INVALID_CONTRACT while retaining usable rows. Automatic paging stops until explicit
refresh begins a new first-page traversal.

[catalogRowToAsset](../../frontend/src/fusion/catalog/projection.ts) preserves the
full row alongside picker metadata. It only projects an available,
complete 24-hour percentage-point change. The required `supplyValueUsd` observation
preserves provider-reported USD supply valuation separately from raw token supply.
Available Clanker/Bankr valuation projects into `AssetInfo.catalogMetrics.supplyValueUsd`
with its original fetch/measurement timestamps for the existing minimum-cap filter.
Stale and unavailable valuations remain absent from that legacy projection.

`creator` is an optional validated provider address (Clanker `admin`, falling back
to `msg_sender`; Bankr `launcher`). `launchedAtMs` retains `deployed_at`/`deployedAt`
as Unix milliseconds. Missing metadata stays absent; malformed supplied metadata
is an invalid source response. These fields project to legacy `trending.creator`
and `trending.createdAt` for the existing table metadata.

`reportedChanges` separately preserves provider-labelled 1/4/12/24-hour percentage
returns, including zero and negative values. Each observation retains its source,
fetch time and optional provider measurement time. `windowHours` is the provider's
label, not proof of a full historical interval. Coverage is `partial` when known
launch time is inside that window, otherwise `unknown`; it can never be `complete`.
Partial claims require the row's launch time so presentation can qualify them as
since launch. If measurement time is absent, fetch time only bounds launch age;
it does not become a measurement timestamp or verify a historical interval.

UI consumers should label these values **Provider reported** with the declared
window and qualify partial history as **since launch**, showing launch/measurement
times when needed. Stale reports retain stale treatment. Do not feed these claims
into `AssetInfo.change` or `trending.changes`, whose fixed-day interpretation still
requires a complete 24-hour interval. The full claims remain available through
`CatalogPickerAsset.catalogRow.reportedChanges`. Empty arrays mean no reported
window, not zero return. Stocks carrying only `priceSource` and `depth2PctUsd`
still have unavailable prices/returns; neither field is a USD price.

Page validation binds row provenance to requested sources and every available/stale
observation source to both requested sources and the row provenance. Missing metrics remain absent. It never
invents a pool, launch venue, registration, transaction capability, or price from
a different valuation source. Exhaustively handle every state with assertNever.
Claude owns component wiring and visual choices; do not replace loading/error or
wallet safeguards while integrating this data boundary.

The reusable [fixtures](../../packages/catalog-contracts/src/fixtures.ts) export
`populatedRow` and `catalogFixtures`: populated, empty, partial, partialEmpty, cached,
failed, singleEmpty, singleCached and singleFailed. They include a source/fork
identity, valid zero price, max uint256 supply, stale windowed volume and missing
return. Use these exact fixtures for future backend serialization, frontend decoding
and component reviews. Inapplicable observation decoding is also covered by tests.

The HTTP backend is described in [Catalog server](CATALOG-SERVER.md). The legacy
client remains available while Claude migrates consumers. Portfolio registry
behavior is unchanged. Portfolio native/deposit-index valuation contracts,
wallet/transaction/tax variants and actual HTTP fixture execution belong to their
own implementation slices. Do not treat catalog provenance as portfolio registration.

## Verification

`npm run typecheck:catalog`, `npm run test:catalog`, frontend typecheck and the tools
checker validate package usage. `npm test` includes the catalog suite. The suite
checks JSON round trips, zero and uint256 precision, malformed unknown input,
source/fork consistency, partial/empty/cache distinctions, stream version handling,
browser bundling, and a compiler regression that intentionally omits a variant and
expects the never-parameter diagnostic. It uses the existing test inventory runner.

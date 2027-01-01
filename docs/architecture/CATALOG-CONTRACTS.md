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
Clanker/Stocks, page size to 1–100, and cursor to 1–4096 characters or none.
The indexed API binds opaque cursors to the query, sort, execution snapshot,
launch coverage, labels and eligibility revision. Both load protocols list every
indexed Clanker and the current stored ranking. Only `fusion_app.ready_clanker` gives
a row verified capabilities. [Every other row is unavailable](CLANKER-INDEX.md#listing-and-eligibility).
Exact lookup and text search share this rule. The GET contract cannot express
capability and returns verified rows only. Missing labels use the token address. Without
provider rank observations, Trending puts verified launches first, newest first.
A picker stock requires a reviewed executor pool and a fresh two-way [stock check](CATALOG-SERVER.md#coinbase-cstocks). Missing evidence degrades coverage and leaves totals unknown. Unsupported entries are excluded before pagination.

A continuation, watch or hydration request rechecks membership against the
current checkpoint. Changed eligibility, expiry or eviction returns
`409 STALE_CURSOR`. Refresh starts a new snapshot and can recover a surviving
anchor. The indexed service retains up to 32 snapshots per load protocol for
five minutes and never falls back to older approvals or a cached outage page.

| Outcome | Envelope | Read state |
| --- | --- | --- |
| Every source succeeds, populated | 200, complete | ready |
| Every source succeeds, zero matches | 200, complete | empty |
| Some source is partial, or one succeeds while another fails, including zero matches | 200, partial | partial |
| Every source fails, usable cached page | 200, cached | cached |
| Every source fails, no usable cache | 503, CATALOG_UNAVAILABLE | failed |

Pages must describe each requested source once. A partial source carries a
fetch time and a warning. This lets a single-source page expose verified rows
while route checks are pending. An entirely failed source set requires an error
or an explicitly cached response. Cached pages retain their original source coverage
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

## Reading a snapshot

Import row, page, snapshot and `CatalogReadState` types from the package. The app's
tables read [asset rows](UNIFIED-ASSET-DATA.md) from `/api/v1/load`, not this API.

Loading has no data. Ready, empty, partial, cached and refreshing carry a snapshot.
Failed has an error without usable data; refresh-failed retains the last usable
snapshot with its error. `catalogSettledState` classifies a validated snapshot;
partial-empty must remain partial, and cached-empty must remain cached.

The required `supplyValueUsd` observation preserves provider-reported USD supply
valuation separately from raw token supply.

`creator` is an optional validated provider address (Clanker `admin`, falling back
to `msg_sender`). `launchedAtMs` retains `deployed_at`
as Unix milliseconds. Missing metadata stays absent; malformed supplied metadata
is an invalid source response.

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
times when needed. Stale reports retain stale treatment. A fixed-day change still
requires a complete 24-hour interval. Empty arrays mean no reported
window, not zero return. The cStock reader joins issuer identities to pool-specific USD marks and provider-reported 24h changes.

Page validation binds row provenance to requested sources and every available/stale
observation source to both requested sources and the row provenance. Missing metrics remain absent. It never
invents a pool, launch venue, registration, transaction capability, or price from
a different valuation source. Exhaustively handle every state with assertNever.

The reusable [fixtures](../../packages/catalog-contracts/src/fixtures.ts) export
`populatedRow` and `catalogFixtures`: populated, empty, partial, partialEmpty, cached,
failed, singleEmpty, singleCached and singleFailed. They include a source/fork
identity, valid zero price, max uint256 supply, stale windowed volume and missing
return. Use these exact fixtures for future backend serialization, frontend decoding
and component reviews. Inapplicable observation decoding is also covered by tests.

The HTTP backend is described in [Catalog server](CATALOG-SERVER.md). Portfolio native/deposit-index valuation contracts,
wallet/transaction/tax variants and actual HTTP fixture execution belong to their
own implementation slices. Do not treat catalog provenance as portfolio registration.

## Verification

`npm run typecheck:catalog`, `npm run test:catalog`, frontend typecheck and the tools
checker validate package usage. `npm test` includes the catalog suite. The suite
checks JSON round trips, zero and uint256 precision, malformed unknown input,
source/fork consistency, partial/empty/cache distinctions, stream version handling,
browser bundling, and a compiler regression that intentionally omits a variant and
expects the never-parameter diagnostic. It uses the existing test inventory runner.

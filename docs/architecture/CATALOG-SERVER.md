# Catalog HTTP server

The catalog runs in a dedicated TypeScript Node.js process under `backend/src/`.
The server owns [load and Trending](LOAD-V2-COMPATIBILITY.md), the standalone
catalog, [local route checks](CLANKER-VAULT-EXECUTION.md#on-demand-registration)
and health reporting. This process owns aggregation, provider transport,
caches and cursor checkpoints.
`packages/catalog-domain/src/` contains pure provider identity checks and Base
Clanker deployment metadata shared with legacy venue adapters; it does not import
frontend code. Shared response contracts remain in `packages/catalog-contracts`.

The browser still requests same-origin `/api/v1/assets`. Next routes forward to
the required `CATALOG_BACKEND_URL`.
The proxy forwards only the query and an Accept header, rejects redirects, enforces
a 45-second deadline and two-megabyte response limit, validates catalog responses,
and translates unavailable/malformed backend responses to 503 `CATALOG_UNAVAILABLE`.
Legacy API routes, wallet flows, the read-only RPC proxy and metadata remain in Next.

`npm run dev` supervises both processes; `npm run build` builds the backend bundle
and Next; `npm run start` supervises both production processes. Backend-only commands
are `dev:backend`, `build:backend`, `start:backend`, `typecheck:backend`,
`format:check:backend` (Prettier with `backend/.prettierrc.json`), and `lint:backend`
(ESLint with `eslint.config.mjs`, which covers `backend/src` only). Dependencies
are installed through the existing root setup, with no separate backend install.
Set `CATALOG_PORT` and `CATALOG_HOST` explicitly as described in the [fork runtime guide](FORK-RUNTIME.md). Ports must differ from
the frontend and fork ports. Standalone backend commands receive exported environment
variables; the root workflow also loads the root `.env`. `main.ts` checks its settings with
`loadBackendEnv` in `backend/src/config/env.ts` before it opens a file or contacts the fork.
It passes the typed result to `createCatalogServer` and `startIndexedCatalog`, which hand it to
the deployment loader, the fork readers, the stock supply read, the launch index's RPC client and
route registration. `verifyRuntime` in `backend/src/startup.ts` then checks the pin file, the
deployment files and the fork, and returns the verified pin. `main.ts` passes that pin to the same
two functions. No module reads the pin file when it is imported.

Compose adds a separate `backend` service sharing the existing Anvil network namespace.
It reads the demo manifest and metadata from read-only mounts. The optional
indexed configuration adds a writable catalog volume. No backend port is published.
Frontend startup waits for backend health, and its server-side proxy uses loopback in
that namespace. Rebuild/recreate backend and frontend without replacing Anvil or
rerunning bootstrap/populate to retain the current seeded state. The backend can be
restarted independently, though its process-local cursors become stale.

`GET /api/v1/health` rechecks the local fork and reports catalog protocol version 1. Failed preflight returns HTTP 503.
An error that no check has a code for is `UNEXPECTED` with its `cause` in `verifyRuntime`'s result. Health, runtime and
identity then log that cause as `catalog.http.unexpected` and return the generic 500.
With indexing enabled, `clankerIndex` reports local
[coverage and gaps](CLANKER-INDEX.md#canonical-coverage) or an index error.
Readiness alone cannot establish full coverage. Next proxies this response. Both endpoints
disable downstream HTTP caches. Unsupported methods return 405; unknown backend
paths return 404. Unexpected defects are logged at the Node request boundary and
return a generic 500; expected provider/input failures retain the shared contract.
Root supervision terminates the sibling process if either exits.

## Start, shutdown and crash policy

Both backend processes start through `bootstrap` in `backend/src/bootstrap.ts`. It takes the loaded settings, creates
the logger, installs the process handlers and starts the service. Each entry point says how to build its service.

| What happens | Log event | Result |
| --- | --- | --- |
| A setting is missing or invalid | `config.invalid` | Exit 1 before listening |
| A startup check fails | `catalog.start.failed` | Exit 1 before listening |
| A port can't be opened | `catalog.listen.failed` or `gateway.listen.failed` | Shutdown, then exit 1 |
| A catalog request fails unexpectedly | `catalog.http.unexpected` | That request answers 500 and the server keeps running |
| A gateway request fails unexpectedly | `gateway.upstream` | That request answers 502 and the gateway keeps running |
| An unhandled rejection or uncaught exception | `process.fatal`, with its `source` and `error` | Shutdown, then exit 1 |
| SIGTERM or SIGINT | None | Shutdown, then exit 0 |
| The launch index fails to stop | `catalog.shutdown.failed` | Exit 1 |

`catalog.start.failed` has the `code` of the check that failed. If a start fails in another way, such as an RPC
connection lost halfway or a configured path that is a directory, the line has only the error's `name`.
The launch index and route registration check their own setup after `verifyRuntime`, and add these codes:

| Code | What is wrong |
| --- | --- |
| `INDEX_OPEN_FAILED` | The launch index's database can't be opened. `catalog.index.open.failed`, on the line before, has the `error` |
| `ROUTE_RPC_NOT_LOCAL` | Route registration is on, but `RPC_URL` isn't `http://127.0.0.1` with a port |
| `ROUTE_RPC_NOT_STRATEGY` | The deployment is a strategy vault, but `RPC_URL` isn't the isolated strategy fork |
| `ROUTE_DEPLOYMENT_UNSUPPORTED` | The deployment isn't a Clanker vault with route policy version 1 |
| `ROUTE_FORK_MISMATCH` | The RPC isn't an Anvil fork of Base at the verified pin |
| `ROUTE_DEPLOYMENT_BLOCK_MISSING` | The fork doesn't have the deployment's block |
| `ROUTE_DEPLOYMENT_UNVERIFIED` | The contracts on the fork couldn't be checked, or don't match the deployment file |

If a request fails after its response headers were sent, the server closes that connection instead of answering 500
or 502, so the client sees a broken response rather than a complete one.

An unhandled rejection or uncaught exception is a defect, and the process can't trust its state after one. On stage,
Compose starts it again (`restart: unless-stopped` in `deploy/compose.stage.yaml`). The other launchers don't.

A shutdown runs once, whatever asks for it first. It stops accepting connections, waits for the open requests, then
stops the launch index and closes its database. `CATALOG_SHUTDOWN_TIMEOUT_MS` limits all of this for the catalog.
The gateway's limit is fixed at 50 seconds (`GATEWAY_SHUTDOWN_TIMEOUT_MS` in `config/constants.ts`). At the limit
the process exits without waiting further. A second signal of the same kind ends it at once.

## Logging

Both backend processes log through `createLogger` in `backend/src/config/logger.ts`. `bootstrap.ts`
creates it and passes it down; no other backend module writes to `console`. Each event is one JSON line with `time`,
`level`, `event` and the event's own fields, such as `code`. An `error` field holds the error's `name`,
`message` and `stack`. For an ethers error it holds the short message, because the full one repeats the request with
the RPC URL. Warnings and errors go to stderr, the rest to stdout. `LOG_LEVEL` is `debug`, `info`
(the default), `warn` or `error`. Never put a secret or a setting's value in a field.

Search by `event`. The catalog uses `config.invalid`, `identity.io`, `Fusion history RPC unavailable`,
`Fusion valuation failed` and the `catalog.*` names, for example `catalog.start.failed` and
`catalog.index.retry`. The gateway uses `config.invalid` and the `gateway.*` names, for example
`gateway.upstream` and `gateway.oidc.reject`. Both log a defect as `process.fatal`.
`catalog.provider.http` appears only at `debug`.

A failed read inside the asset collection doesn't fail the request. The answer leaves out what couldn't be read, and
the cause is logged:

| Log event | What failed | Result |
| --- | --- | --- |
| `catalog.origin.failed` | The check that the RPC still serves the same fork | Every source is unavailable until a check passes |
| `catalog.validation.failed` | The check that cached rows belong to canonical blocks | The rows count as not verified |
| `catalog.approved.failed` | The read of approved Clanker assets | Those assets are left out |
| `catalog.stocks.failed` | The read of which stocks the deployed executor accepts | No stock is ruled out. The check before launch still decides |
| `catalog.fusion.failed` | The read of a factory's registry or indexes | The Fusion source is stale or unavailable. If only an earlier factory failed, its indexes are left out |
| `catalog.fusion.partial` | One or more index reads or prices in a valuation, with a `count` and the first `vault` and error | An index that can't be read is left out. One without a quantity or price has a partial value |
| `catalog.history.failed` | The read of an index's trades and past values, from the RPC or the history database | The indexes have no history, volume or returns in this answer |
| `catalog.image.failed` (`debug`) | The read of an index's image | The index has no image |
| `identity.io` | The read of a local identity file for an index's image, with the file system's `code`. A missing file isn't logged | The index has no image |
| `catalog.identity.unverified` | One or more registered indexes, with a `count` and the first error | They stay pending until a later read |
| `catalog.rows.invalid` | One or more provider rows, with a `count` and the first error | They are left out, and the source reports invalid data |
| `catalog.source.failed` | A source, through a defect | That source is unavailable |
| `catalog.collection.failed` | The whole read for a version 2 load request, through a defect | Every requested source is unavailable |
| `catalog.registry.warm.failed` | The background registry read, through a defect | The next read stays scheduled |

Pricing a Clanker V0 or V1 constituent asks Clanker's public index for its launch transaction. If that request fails,
the constituent has no price, and its error in `catalog.fusion.partial` reads `Launch locator failed:` with a code:
`REQUEST_FAILED`, `HTTP_ERROR`, `BODY_TOO_LARGE` or `INVALID_RESPONSE`.

The nested basket catalog logs its own reads:

| Log event | What failed | Result |
| --- | --- | --- |
| `catalog.admission.partial` | One or more eligibility checks for the picker, with a `count` and the first `vault` and error | Those baskets are `unknown` and the page is partial |
| `catalog.nested.failed` | The page, with its `kind` | The request answers 503 `UNAVAILABLE` |

The launch index's background jobs log `catalog.index.retry` with a `code` and the job as `source`: `history`,
`approved`, `pairs`, `priority` or `routes`. The code `UNEXPECTED` is a defect in that job, and `STORAGE` is a failure
of the index's database. Both lines also have the `error`, and so does `RPC_FAILURE` when the launch provider's request
threw. The job runs again later. The same code from the same job is logged at most once a minute.

`catalog.route.read.failed` has the `error` of a failed route read and its name as `read`. After `registered`,
already registered routes aren't checked first. After `onChain`, the saved route checks aren't used in this run.
After `probe`, the launch's route couldn't be checked: a request answers `retry`, and the background job tries again.

## Read-only POST /api/rpc

Next sends allowlisted JSON-RPC 2.0 reads and simulations to the configured
execution RPC. The wallet submits transactions directly. The proxy rejects
writes, Anvil administration and transaction-pool methods, including in mixed
batches. It checks the Origin header when present and accepts up to 256 KiB of
JSON with 1–80 calls, distinct IDs and array parameters. `eth_getLogs` requires
an address or nonempty address list and explicit hex block numbers with
`0 ≤ toBlock − fromBlock ≤ 10,000`.

The frontend server applies `RPC_REQUEST_TIMEOUT_MS` to each upstream HTTP
request through body consumption. It accepts integer milliseconds from 1 to
120,000. Missing or invalid values prevent startup. Client cancellation
also aborts the fetch. This setting is independent of the catalog deadline,
[Anvil startup](CLANKER-VAULT-DEMO.md#repeatable-indexed-preset) and wallet confirmation.

| HTTP status | Code | Cause |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | Invalid origin, body, method or batch |
| 429 | `RPC_CAPACITY` | 12 requests already in flight, per-process read budget exceeded (configured via `RPC_READS_PER_MINUTE`), or upstream 429 |
| 502 | `RPC_UNAVAILABLE` | Configuration failure, connection loss, redirect, other upstream HTTP failure or invalid reply |
| 504 | `RPC_TIMEOUT` | Proxy deadline, transport timeout or upstream HTTP 408/504 |

Responses use `Cache-Control: no-store`. Every request ID must have exactly one
reply, in any order, with either a result or a JSON-RPC error. Valid replies
preserve simulation revert data and null receipts. A timeout or null receipt
leaves the transaction outcome unresolved. Follow
[transaction recovery](TRANSACTION-RECOVERY.md) before attempting another submission.

## Standalone GET /api/v1/assets

| Parameter | Default | Contract |
| --- | --- | --- |
| `q` | empty | Trimmed search, up to 200 characters; case-insensitive substring of name, symbol, address, or stock category |
| `sources` | `clanker,stocks` | Comma-separated unique nonempty subset in normalized Clanker, Stocks order |
| `sort` | `interleaved-discovery` | `provider-ranking`, `newest`, or `interleaved-discovery` |
| `limit` | 20 | Integer 1–100 |
| `cursor` | absent | Opaque continuation, up to 4096 characters |

Unknown/repeated parameters, duplicate sources and unsupported sort values return
400 `INVALID_QUERY`. Provider ranking uses a single source, either Clanker trending
rank or the bundled cStock directory order. Blended discovery rotates the source
order across small pages and interleaves each source's fetched rows. Newest orders
available candidates by reported launch time, placing unknown times last. Neither
newest nor discovery promises a market-wide ranking: coverage is limited to the
requested public feeds and fetched windows. Stocks have no launch timestamp in the
current adapter. A sorted feed is not a portfolio registry.

The adapter fetches batches of at most 20 launch rows. The bundled list has a 5,000-contract limit.
The server checks matching itself and scans up to four provider pages when a batch
has no matching, unseen rows. A non-exhausted bounded scan reports a source failure,
not a successful no-match result. A response may contain fewer rows than `limit`;
follow `nextCursor` until absent. Source `complete` means this source read succeeded,
not that the entire upstream universe was downloaded. `nextCursor` describes more
work. Provider `partial`/`incomplete` flags and malformed pages are failed coverage,
never a fabricated complete result.

Rows merge by source chain and lowercase address, never symbol. For duplicates,
the issuer directory takes precedence for stock metadata.
Other sources can fill missing metrics and add provenance.
Each metric retains its own source and timestamps. Already-emitted identities are
suppressed on later pages. Late provider duplicates do not rewrite earlier pages.

## Coinbase cStocks

Three files and one contract answer three different questions about a stock:

| Question | Decided by | Count on 24 December 2026 |
| --- | --- | --- |
| Is it listed? | `cstockListing.json`, from [Base's page](https://www.base.org/markets/stocks), joined to the issuer's `cstocks.json` by contract | 136 |
| Does it have a reviewed market? | `cstockPools.json` | 41 |
| Can it be bought here? | `assetKind` on the deployed executor | 38 on a new deployment at the pinned fork |

The IQQc, IVVc and SOXXc pools are newer than the pinned block, so deployment leaves them out.
An executor's stocks are fixed when it is deployed: an older deployment keeps its 14.
The backend reads the executor every 30 seconds. A stock it doesn't accept is listed last with
`route-unavailable`, and the picker doesn't let anyone select it. If the executor can't be read,
rows stay `unverified` and the check before launch decides.

Stocks, Trending, All and selection lookups share this source. These are the original 14 markets;
the other 27 are in `cstockPools.json`.

| Symbol | Stock contract | Aero CL10 pool |
| --- | --- | --- |
| AAPLc | `0xb200000000000000000000C2e324d24d7eEcd1fb` | `0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6` |
| AMDc | `0xB2000000000000000000000d8Ce462E99ee7A47B` | `0x138Cb591C4A7D854D796E1906af8228d84CB7642` |
| AMZNc | `0xb200000000000000000000d9192b6B456483C2E8` | `0x532e0F46d1e528507FC9454d5847C231f23bDDf6` |
| ANTc | `0xb20000000000000000000016e38FD364d271Ba28` | `0x599C4225FE90214795a0be228D20d7680f8CED15` |
| GOOGLc | `0xb2000000000000000000002D0BA3164cc74f58B7` | `0x16c70F04C3080a127486Cdf5a4C33c066bBF47C3` |
| METAc | `0xb2000000000000000000008bC8786B856E61707C` | `0xd072410fa13D242e1d53721Bcf7AF02e3455DC96` |
| MSFTc | `0xB200000000000000000000Ab99cFa739E253872B` | `0x2740C0faAb738F6e346e545fDE02aEF9B1A01ee7` |
| MSTRc | `0xb2000000000000000000004884b426556b92883d` | `0x66DCd42E6314B287110922AE36cB2a8bdEECc153` |
| MUc | `0xb200000000000000000000Fd2f87532B90095211` | `0x41e21950362B1014bC629252ecFFF8fcA5F1646C` |
| NVDAc | `0xb20000000000000000000078ee7ce2fE4908108C` | `0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC` |
| PLTRc | `0xb2000000000000000000007d16372840dF4dAbbe` | `0xA0473ceD0cd1bfB857e3E04B5FA4b6aF18C5e44d` |
| SNDKc | `0xb200000000000000000000397293Cb8cda9a10c5` | `0x2836e062a3fe75943a7F4A552E2365b98E414E75` |
| SPCXc | `0xb2000000000000000000007b9fcbd005511aCBd5` | `0x880dB7Dda4407D99508574E680d067D1164B3cFE` |
| TSLAc | `0xb2000000000000000000001e800a7f5189430cD0` | `0x7A33000372f3F028f074182CCb9d16cBEEfBF920` |

The [current Aero factory](https://raw.githubusercontent.com/dromos-labs/metadex-slipstream-public/main/deployment-addresses/cl-base.json)
is `0x9CB220581b91b0C83223012FE69688b92aD07a76`. The reviewed pool file
`backend/src/catalog/cstockPools.json` records the factory, Base chain 8453,
native USDC and tick spacing 10. The fee can vary. At Base block 69033650,
each factory `getPool(USDC, stock, 10)` matched its recorded address, each pool
reported the expected factory, token0 USDC and token1 stock, and each had positive
in-range liquidity. Repeat those checks before changing a binding. Trading or
redemption still requires independent deployment and transaction checks.

### Market data

The backend embeds the selected issuer identities from `backend/src/catalog/cstocks.json`.
The Coinbase directory is read only during manual refresh. [DEX Screener pairs requests](https://docs.dexscreener.com/api/reference), at most 30 pools each,
use the comma-separated pool addresses at `/latest/dex/pairs/base/{pairIds}`.
Only matching chain, venue, unique pool address, stock contract and USDC quote
are admitted. Name and ticker come from the issuer. Neither pool order nor
symbol controls identity.

| Picker column | Observation |
| --- | --- |
| Asset | Local issuer name, ticker, Base address and content-addressed icon |
| Unit value | Pool-specific `priceUsd` |
| 24h | `priceChange.h24` in percentage points |
| Volume 24h | The pool’s `volume.h24` in USD, counted once |
| Supply value | Raw Base token `totalSupply()` divided by 10^8, multiplied by the pool price in USD |

The provider reports h24 windows without a completeness guarantee. The table
shows “coverage unknown” for those windows. Missing fields stay unavailable,
and a returned zero remains valid. The USD mark describes one token. The
issuer’s UI multiplier only affects the display of share equivalents. The supply
value describes the cStock issuance on Base and differs from the public company's
market capitalization, pool liquidity and provider circulating supply estimates.

The supply reader uses `RPC_URL`. It selects the local head, then queries Multicall3 at its canonical hash for chain 31337 and raw token supplies. Historical timestamps are preserved independently of the wall clock and live price observations. A failed supply read leaves the other three metrics available.

The stock reader coalesces requests and caches successful windows for 30 seconds.
The unified load collection can reuse qualified stale fields for up to five
minutes during an outage. A partial window prompts a five-second retry. A cold
outage still leaves searchable identity rows. The Stocks tab keeps alphabetical
order.

### Maintenance and tests

Run `npm run refresh:cstocks` to update identity metadata manually.
This separate maintenance command reads the [Coinbase directory](https://docs.base.org/sdks/tokenized-stocks/api-reference/list-tokenized-stocks)
and its positive-supply subset to validate issuer data, then filters by Base's list
before saving JSON or fetching icons. A missing contract,
changed ticker, unexpected decimals, unissued token or invalid pool list fails
the refresh. The previous JSON remains intact. A normal rebuild never expands
the list. Review the three files and the local icons, build and restart the services.

Run `npm run refresh:stock-pools` to look for new markets. It needs a Base RPC and only appends Aerodrome
CL10 USDC pools with in-range liquidity and at least 50,000 USDC. After reviewing them, regenerate
`A3StockPools.sol` with the contracts package's export script, update the accepted preview hash in
`strategyWiring.ts`, and redeploy.

Run `npm run test:catalog` and `npm run build`. Against a configured running app,
`npm run test:cstocks` checks the real provider logic, picker, exact market
bindings and selection flow with deterministic upstream responses.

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
retry. Transport logs (`catalog.provider.http`, at `debug`) record source, outcome, cache/coalescing state, latency and
age without request search terms or payloads.

Clanker identity validation reuses the existing Base deployment/type checks.
Structurally valid unsupported factory/type rows are skipped while retaining admitted
rows and the upstream continuation; malformed identities or market data fail the page.
Clanker's reported `marketCap` maps to `supplyValueUsd` with its own measurement
time. Observations older than two minutes are marked stale. The Stocks adapter
validates the issuer snapshot and enriches identities from the 41 reviewed pools.
Market values preserve zero and report missing fields as unavailable. Cached
provider bodies retain their original fetch time. Reported 24-hour statistics
carry unknown historical completeness, or partial
coverage beginning at a known recent launch; they never claim a verified full
historical interval. No catalog observation grants transaction capability.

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

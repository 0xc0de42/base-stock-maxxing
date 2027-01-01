# Fusion catalog HTTP server

The [Fusion API](../../backend/src/indexing/main.ts) owns product requests,
catalog ordering, transaction review coordination and application state.
The frontend server calls Fusion directly at `BACKEND_URL`. PostgreSQL 16
holds indexed chain facts, reader observations and Fusion data. Ponder's
private SQL endpoint and SSE stream support catch-up and reconciliation.
The API has no blockchain RPC client, signer or node credentials.

## Request boundary

The browser calls same-origin Next routes. The [service client](../../frontend/src/fusion/catalog/service.ts)
adds the local service credential in development or the
[active release's credential](LIGHTSAIL-DEPLOYMENT.md#service-credential) in
staging. Fusion [authenticates](../../backend/src/http/auth.ts) a single
Bearer credential before reading a body. In staging it also checks the
credential's environment, release and expiry on every request.

The [product router](../../backend/src/http/routes/product.ts) accepts the
following operations. It rejects cross-site requests and conflicting origins.
Identity uploads and registration require an exact `PUBLIC_APP_ORIGIN`.
Invalid credentials return 401. Invalid origins return 403. Other routes or
methods return 404. POST requires JSON and accepts up to 16 KiB except for
identity uploads. The listener applies a 45-second deadline and disables
downstream caching.

| Method and path | Responsibility |
| --- | --- |
| `GET /api/v1/runtime` | Public manifest, fork pin, runtime and index generations, coverage and capabilities |
| `GET /api/v1/health` | Readiness and protocol version, scheduling progress, job failures and route counts |
| `GET /api/v1/assets` | [Standalone catalog](#standalone-get-apiv1assets) for Clanker and stock identities |
| `POST /api/v1/load` | [Asset queries](UNIFIED-ASSET-DATA.md), including load v2 bootstrap, hydration, lookup and revision checks |
| `POST /api/v1/assets/trending` | Unversioned picker query with its own cursor store |
| `POST /api/v1/assets/route-check` | Read-only status for a saved Clanker path. The strict request includes `readOnly: true`. |
| `POST /api/v1/assets/route-register` | Explicit selection on a capable fork. The launcher alone can submit a verifier transaction. |
| `POST /api/v1/nested/catalog` | Indexed child candidates and draft-specific admission checks |
| `POST /api/v1/nested/simulate` | Read-only, account-bound review of a specific basket action |
| `POST /api/v1/identity` and `GET /api/v1/identity/<sha256>` | Publish and retrieve a validated, content-addressed identity |
| `GET /api/v1/approval-removal/<hash>` | Staging-only proof from the launcher. Missing evidence returns 404, a mismatch 409 and an outage 503. |

See [fork operations](INDEXER-RUNTIME.md#restricted-fork-operations) and
[transaction recovery](TRANSACTION-RECOVERY.md) for signer checks and
uncertain submissions. Neither route status nor registration authorizes a
user's funded transaction.

## Start, shutdown and crash policy

Use the [fork launcher](FORK-RUNTIME.md) or [split dev guide](SPLIT-RUNTIME.md)
for the integrated stack. A provision job validates the actual deployment
and writes the binding. Each service receives its own protected environment.
The API uses `CATALOG_HOST` and `CATALOG_PORT` (3001 in Compose), a writable
identity directory, PostgreSQL role `fusion`, `PONDER_SQL_URL`, the expected
scope and generation and the sanitized binding. Invalid settings, inaccessible
identity storage or a failed public bind stop startup. An inaccessible
private socket disables that caller's capability.

The [application](../../backend/src/indexing/application.ts) binds the
listener before starting workers. A listening socket alone does not establish
readiness. [Health checks](../../backend/src/indexing/health.ts) require
a fresh reader head bound to the expected pin, deployment, manifest,
instance and profile. The published local stream and the fully reconciled
consumer cursor must match its height and hash. Base coverage can lag
independently. Inspect `coverage.base` and `routes` separately even after
a successful health response.

| 503 code | Operator check |
| --- | --- |
| `FORK_UNAVAILABLE` | Check the reader lease, instance, deployment, factory binding and canonical hash. |
| `INDEXING` | Compare execution, local and scheduled progress. Wait for the verified boundary before retrying. |
| `INDEX_UNAVAILABLE` | Inspect database access, published generation, query failures and worker health. |

SIGTERM and SIGINT close listeners, cancel active work, stop workers and
close the pool within `CATALOG_SHUTDOWN_TIMEOUT_MS`. An unexpected HTTP
defect returns a generic 500. A fatal process defect or failed shutdown exits
with status 1. Restart loses in-memory browser cursors. Durable consumer
progress resumes from PostgreSQL.

## Logging

The [logger](../../backend/src/config/logger.ts) writes structured events.
Use `LOG_LEVEL` of `debug`, `info` (default), `warn` or `error`. Look for
`fusion.settings`, `fusion.start`, `fusion.listening`, `fusion.status.disabled`,
`fusion.index.worker`, `fusion.index.pool`, `fusion.credential.reject`,
`fusion.http.unexpected`, `fusion.shutdown` and `fusion.unexpected`.
In staging `fusion.credential.reject` names why the credential file was
refused. Keep tokens, SQL parameters, credentials and operator records
out of logs.

## Read-only POST /api/rpc

The [Next.js adapter](../../frontend/src/fusion/live/server/rpcProxy.ts)
sends allowlisted JSON-RPC 2.0 reads and simulations directly to the restricted
wallet origin in indexed deployments. It omits service credentials and browser
cookies. The wallet submits transactions directly. The proxy rejects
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
| 429 | `RPC_CAPACITY` | The frontend in-flight limit (`RPC_MAX_IN_FLIGHT`) or the shared wallet budget was reached, or upstream returned 429 |
| 502 | `RPC_UNAVAILABLE` | Configuration failure, connection loss, redirect, other upstream HTTP failure or invalid reply |
| 504 | `RPC_TIMEOUT` | Proxy deadline, transport timeout or upstream HTTP 408/504 |

The [wallet listener](../../scripts/demo/wallet-listener.cts) allows 12 concurrent
requests. Staging and demo allow 600 operations in a rolling minute. On a
local dev fork, the listener starts with 1,000 operations and replenishes
one every 100 ms up to that limit. This accommodates the reads for review,
approval, confirmation and the local settlement audit in a single burst.
Each batch member counts. Frontend reads and direct wallet submissions share
the budget. The runtime selects the profile when it starts the listener.
While a staging demo batch writes, the listener answers each submission with a
JSON-RPC error and doesn't send it. [Reads continue](FORK-RUNTIME.md#pausing-public-submissions).
Responses use `Cache-Control: no-store`. Every request ID must have exactly one
reply, in any order, with either a result or a JSON-RPC error. Valid replies
preserve simulation revert data and null receipts. A timeout or null receipt
leaves the transaction outcome unresolved. Follow
[transaction recovery](TRANSACTION-RECOVERY.md) before attempting another submission.

## Standalone GET /api/v1/assets

The [query parser](../../packages/catalog-domain/src/query.ts) normalizes
sources and rejects unknown or repeated parameters, duplicate sources and
unsupported sort combinations with 400 `INVALID_QUERY`.

| Parameter | Default | Contract |
| --- | --- | --- |
| `q` | empty | Trimmed, up to 200 characters. Match a full address exactly or search literal substrings of address, name, symbol or the stock category. |
| `sources` | `clanker,stocks` | Comma-separated nonempty subset |
| `sort` | `interleaved-discovery` | Also `newest` or single-source `provider-ranking` |
| `limit` | 20 | Integer 1–100 |
| `cursor` | absent | Opaque continuation, up to 4096 characters |

The [catalog adapter](../../backend/src/indexing/catalog.ts) projects only the
verified rows of the picker's inventory, because this contract has no capability
field. The load protocols also carry [unavailable Clankers](CLANKER-INDEX.md#listing-and-eligibility).
Clanker ranking follows the newest eligible launches. Stock ranking uses ticker
order. Missing creator, price, volume, change and supply-value
observations remain absent. Stock supply can be present when the reader
verified it at the current block. No request expands launch coverage.

Follow `nextCursor` until absent. Each process keeps up to 32 cursor records
for five minutes. A record binds the normalized query, page size, next
offset and original data revision. Continuation re-reads the inventory.
Changed bindings or revision, expiry, restart and eviction require a new
search after 409 `STALE_CURSOR`. A healthy empty search succeeds. A usable
source can return partial coverage when another fails. Losing all requested
sources returns 503 `CATALOG_UNAVAILABLE` on a new search.

## Coinbase cStocks

The bundled [Base listing](../../backend/src/catalog/cstockListing.json)
and [issuer snapshot](../../backend/src/catalog/cstocks.json) identify 136
stocks by contract. The [pool list](../../backend/src/catalog/cstockPools.json)
contains 41 reviewed markets. The [stock projection](../../backend/src/indexing/stocks.ts)
requires a matching reviewed pool, executor stock kind, correct currency order, eight token decimals, positive depth and an unlocked market. The [reader](../../packages/indexer/reader/stock-check.ts) quotes exact output from USDC and exact input back to USDC for the same raw quantity. The spot price uses the unrounded pool ratio.

Migration 012 stores the results for the verified deployment and block. Two probes run concurrently, yielding to pending reviews. Cold RPC calls have a 12-second timeout. The reader retries transient failures after five seconds and renews after 60 seconds. A check expires after 120 seconds or as soon as the verified head changes. A failed direction removes the stock before paging. Missing observations and transient failures produce partial coverage and unknown totals. The complete directory stays available for accounting.

These are the original 14 markets;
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
`vaultWiring.ts`, and redeploy.

Run `npm run test:catalog` and `npm run build:backend` for the contract and
bundle. Run `npm run test:indexer:launches` with the [isolated fixture](INDEXER-RUNTIME.md)
for the full inventory, query and eligibility regressions.

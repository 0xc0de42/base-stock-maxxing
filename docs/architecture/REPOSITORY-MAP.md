# Repository map

## Runtime ownership

| Location | Responsibility |
| --- | --- |
| `backend/src/indexing/main.ts` and `backend/src/http/fusion.ts` | Direct API, private status listeners and PostgreSQL consumer |
| `backend/src/bootstrap.ts` | [Start, shutdown and crash policy](CATALOG-SERVER.md#start-shutdown-and-crash-policy) of both processes |
| `backend/src/startup.ts` | Deployment and fork checks. They return the verified fork pin, which `main.ts` passes to the readers and the launch index |
| `backend/src/indexing/config.ts` and `backend/src/config/fusion.ts` | Strict role settings and service identity |
| `backend/src/config/constants.ts` | Chain identifiers, Vercel issuer and audience, external service addresses |
| `backend/src/config/logger.ts` | [Structured logger](CATALOG-SERVER.md#logging) of both processes: one JSON line per event. `bootstrap.ts` creates it and passes it down |
| `backend/src/decode.ts` | Decoding of untrusted text and bytes: JSON, ABI data and signed transactions that don't decode are absent (`Option`), never an exception |
| `backend/src/http/` | Service construction, HTTP dispatch, per-route handlers and bounded body reads |
| `backend/src/assets/` | Asset collection, normalization, loading, snapshots, registry, and history |
| `backend/src/catalog/` | External catalog providers and catalog queries |
| `backend/src/catalog/indexer/` | Blockchain event discovery and persistent indexing |
| `backend/src/catalog/trading-routes/` | Trading path discovery, verification, and background sweeps; these are not HTTP routes |
| `backend/src/nested/` | Nested basket reads and simulation |
| `frontend/src/config/env.ts` | Typed settings of the Next.js server, loaded once per process: the local app's or a [split deployment's](SPLIT-RUNTIME.md#frontend-settings). Routes take them from here and pass them down, and no other server module reads the environment |
| `frontend/src/config/publicEnv.ts` | The settings the browser may see (`NEXT_PUBLIC_*` and `NODE_ENV`), each with its rule. No other browser module reads the environment |
| `frontend/src/config/constants.ts` | Named fixed values that are not settings, and that the browser may see: the chain ids, request timeouts, request and reply size limits, polling times and external addresses |
| `frontend/src/net/` | Builds the provider for the page's chain reads, and reads the JSON a browser sent to a server route, with a size limit and typed errors |
| `frontend/src/fusion/catalog/service.ts` | The [client](SPLIT-RUNTIME.md#frontend-requests) with which server routes ask the backend service |
| `frontend/src/config/logger.ts` | [Structured logger](SPLIT-RUNTIME.md#frontend-logging) of the page and the Next.js server: one JSON line per event. No other frontend module writes to `console` |
| `frontend/instrumentation.ts` and `frontend/src/config/startup.ts` | What the Next.js server does when it starts: it reports refused settings and keeps running. They also log each request that throws |
| `frontend/instrumentation-client.ts` and `frontend/src/config/uncaught.ts` | What the browser runs before the page: it logs the [errors nobody catches](SPLIT-RUNTIME.md#when-part-of-the-page-fails) |
| `frontend/src/fusion/shell/` | Navigation, the page around the sections, and the [error boundaries](SPLIT-RUNTIME.md#when-part-of-the-page-fails) |
| `frontend/app/error.tsx` and `frontend/app/global-error.tsx` | What Next.js shows when a failure is outside the app |
| `frontend/app/api/` | Next.js server endpoints, including proxies to the dedicated backend |
| `frontend/src/fusion/live/server/` | Remaining Next.js server configuration, RPC proxy, and transaction adapters |
| `frontend/src/fusion/index/server/` | Index server operations, including identity persistence |
| `packages/catalog-contracts/` | Shared wire contracts, runtime validation, `Option`, and `Result` |
| `packages/catalog-domain/` | Shared domain logic |
| `packages/fusion-read/` | Chain readers, ABIs, deployment files, and runtime configuration; this package includes runtime-specific code |
| `packages/http/` | [HTTP client](SPLIT-RUNTIME.md#frontend-requests) with a time limit, a size limit and typed errors. It runs in the browser and on the server |

The directory named `frontend` contains both browser and server code. Moving a
module across that boundary requires checking its callers and runtime dependencies;
the directory name alone does not establish browser safety.

## Following an asset request

The Next.js `/api/v1/load` endpoint proxies to the dedicated service. The backend
HTTP dispatcher calls the asset HTTP handler, which selects the load protocol.
The load service uses the configured collection to combine providers and chain
readers, normalize rows, and expose source availability. Index information also
supports discovery and trading-route checks.

Useful entry points, in reading order:

1. [Service construction](../../backend/src/main.ts) and [lifecycle](../../backend/src/bootstrap.ts)
2. [HTTP dispatch](../../backend/src/http/server.ts)
3. [Asset HTTP contract handling](../../backend/src/assets/http.ts)
4. [Load v2 service](../../backend/src/assets/loadV2.ts)
5. [Collection construction](../../backend/src/assets/configured.ts)
6. [Aggregation and source caching](../../backend/src/assets/collection.ts)

See [catalog serving](CATALOG-SERVER.md), [source refresh](SOURCE-REFRESH.md),
and [load compatibility](LOAD-V2-COMPATIBILITY.md) for behavior and policy.

## Tooling and deployment files

| Location | Responsibility |
| --- | --- |
| `scripts/run.cts` and `scripts/run.cjs` | Root command orchestration and its launcher |
| `scripts/demo/` | Local fork lifecycle, checkpoints, funding, and population |
| `scripts/contracts/` | Contract deployment and fork tooling |
| `scripts/deploy/` | Deployment record imports |
| `scripts/maintenance/` | Repository checks and maintained data refreshes |
| `scripts/testing/` | Test discovery and inventory enforcement |
| `docker/` and root `compose.yaml` | Container image and local Compose scenarios |
| `.github/workflows/` | Branch checks, release validation, compatibility checks, and Lightsail deployment wiring |
| `tests/unit/`, `tests/integration/`, `tests/browser/`, `tests/fork/` | Verification grouped by execution scope |
| `docs/architecture/` | Runtime boundaries, contracts, and architecture |

Source directories are distinct from generated output and local runtime state.
Examples include `backend/dist/`, `frontend/.next/`, `test-results/`, and
`.demo-local/`; these are not locations for application modules.

## Indexed runtime

`packages/indexer/` contains the Ponder project, the independent reader and PostgreSQL migrations. `scripts/indexer/` supplies isolated deployment checks and fixtures. `deploy/` holds the split Compose and ingress definitions. `scripts/deploy/` owns release and recovery tooling. See the [indexer runtime](INDEXER-RUNTIME.md) and [CI/CD boundaries](CI-CD.md).

# Fork runtime

Both application servers require one explicit `RPC_URL`. Use a bare HTTP IPv4 loopback origin with an explicit nonzero port, such as `http://127.0.0.1:8545`. The catalog, cStocks supply reads, Clanker scanner, nested simulations and Next RPC routes use that fork. The wallet remains responsible for signing and must pass the existing network, account and deployment checks.

## Migrating a deployment

1. Keep the existing environment and volumes backed up. Compare the deployment's settings with [.env.example](../../.env.example). The example describes an isolated Compose project. Replace its archive placeholder, choose a unique project and select fresh or resume explicitly. Never run fresh on a project you intend to keep active.
2. Remove legacy server keys BASE_RPC_URL, LOCAL_BASE_RPC_URL, CLANKER_BASE_RPC_URL and CSTOCKS_BASE_RPC_URL from the shell, root .env and frontend environment files. The independent production contract planner has its own environment. Do not load it into the fork stack.
3. Give only the Anvil launcher and its pin/preflight steps BASE_FORK_UPSTREAM_RPC_URL. Anvil can fetch state on demand even when the application uses only loopback. The metadata services for Clanker, DexScreener and optional Pinata publishing are independent HTTP services. Catalog observations retain their source.
4. Use absolute paths for FUSION_BASE_FORK_FILE and FUSION_DEPLOYMENT_FILE. The former contains the source chain ID 8453, blockNumber and blockHash. The latter identifies the local deployment on 31337. The fixed fixture uses [demo-pin.json](../../contracts/config/demo-pin.json). Indexed Compose selects the verified runtime pin in its state volume. Select a companion index with FUSION_INDEX_DEPLOYMENT_FILE only when needed. An implicit sibling file is never loaded.
5. Set the same RPC and canonical identity origin for both servers. For host launches replace container paths in the example with absolute host paths. Create a shared identity directory, writable by Next and readable by the backend. Use a writable history directory and a separate cache root per concurrent Anvil writer. Set DEMO_REPO_ROOT to the checkout, DEMO_ANVIL_HOST and APP_HOST to loopback for a native demo, and DEMO_STATE_DIR to the disposable state root. Keep PORT, DEMO_APP_PORT, FRONTEND_URL, PUBLIC_APP_ORIGIN and FUSION_IDENTITY_ORIGIN consistent. Match CATALOG_BACKEND_URL to CATALOG_HOST and CATALOG_PORT. Match RPC_URL to DEMO_RPC_PORT.
6. Explicitly select CLANKER_INDEX_ENABLED and FUSION_LOCAL_ROUTE_REGISTRATION. When indexing is enabled supply an absolute CLANKER_INDEX_FILE prefix. Each pin has a separate SQLite file. Enable registration only with the deployed local route policy and designated verifier. Set METADATA_PUBLISHING explicitly and provide PINATA_JWT only when enabled.
7. Launch with the supervised npm commands or Compose. For direct backend launches export the backend settings separately. Use the project frontend launcher for development and production. It performs preflight before starting Next. Direct Next CLI startup is unsupported. The config rejects launches missing the preflight marker.

The server validates the endpoint before making an RPC call. Startup checks include the chain, Anvil fork height, pinned hash, factory code and deployment block. Receipt hashes and instance IDs are checked when supplied. Configuration errors exit nonzero and identify the setting or failed check. Fix the source of the configuration and restart. Never change the expected pin to silence a mismatch.

## Persistence and recovery

Anvil stores local mutations in the chain state file. Remote fork storage is separate. The launcher sets a dedicated HOME under ANVIL_CACHE_ROOT, partitioned by the binary build, Base mode, source chain, pin and ANVIL_ORIGIN_ID. Assign a new nonsecret origin ID when switching providers. Use separate writable roots for concurrent processes. The Compose cache volume survives container replacement. A warm cache still requires archive access during startup.

Set all ANVIL_* settings in the example explicitly. ANVIL_STATE_INTERVAL_SECONDS controls periodic dumps, ANVIL_MAX_PERSISTED_STATES sets historical retention and ANVIL_COMPUTE_UNITS_PER_SECOND configures Anvil's own provider limiter. Tune these values to the host and provider. Indexed operation may pause during large dumps.

The preset stops the servers and Anvil before archiving. It hashes the stopped generation in chunks and publishes its directory by renaming the pending directory. Restore verifies file membership and hashes before moving the current generation. Keep the private directory out of logs and CI artifacts. A pending directory indicates interrupted archival. Preserve it and inspect the source and destination before recovering. Archives created before integrity metadata was introduced cannot be restored by this command. Resume of an active volume requires a pin and the chain, account, funding, deployment and bootstrap files. It does not validate a sealed archive. The catalog volume is independent.

## Verification

Run `npm run test:fork-startup` with Docker Compose available. It exercises the startup contract and renders Compose with a synthetic archive URL. Run `npm run validate` for the repository checks. Follow the [fork scenarios](../testing/FORK-SCENARIOS.md) only on isolated QA state. Verify the fork header and actual receipts, logs, balances and historical reads after replacing the container. Test archive denial separately and record failed requests.

## Startup configuration by owner

The example values are explicit inputs. The application does not copy them into a missing environment. The [role schemas](../../packages/fusion-read/src/runtimeConfig.ts) and [launcher schema](../../scripts/demo/anvil-settings.cts) define numeric bounds. Flags use exactly `0` or `1`.

| Owner | Required settings | Validation |
| --- | --- | --- |
| Both servers | RPC_URL, RPC_REQUEST_TIMEOUT_MS | Local fork origin, timeout in milliseconds from 1 through 120000 |
| Both servers | FUSION_DEPLOYMENT_FILE, FUSION_BASE_FORK_FILE, DEMO_INDEXED_PRESET | Absolute deployment and pin paths, explicit preset flag |
| Both servers | FUSION_IDENTITY_ORIGIN, FUSION_IDENTITY_DIRECTORY | Canonical HTTP or HTTPS origin and accessible absolute directory |
| Catalog | CATALOG_HOST, CATALOG_PORT, CATALOG_SHUTDOWN_TIMEOUT_MS | Bind host, valid TCP port, positive drain deadline |
| Catalog | RPC_BATCH_MAX_COUNT, RPC_BATCH_STALL_MS, ROUTE_POLL_INTERVAL_MS | Positive count and polling interval, nonnegative batch delay |
| Catalog | FUSION_VALUATION_INTERVAL_MS, FUSION_HISTORY_FILE | 15000 through 120000 ms, absolute path with writable parent |
| Catalog | CLANKER_INDEX_ENABLED, FUSION_LOCAL_ROUTE_REGISTRATION | Registration requires indexing. Only enabled indexing accepts CLANKER_INDEX_FILE |
| Next | APP_HOST, PORT, PUBLIC_APP_ORIGIN, CATALOG_BACKEND_URL, DEMO_STATE_DIR | Bind host, TCP port, canonical origins, absolute state path. Public and identity origins must agree |
| Next | RPC_READS_PER_MINUTE, RPC_MAX_IN_FLIGHT, CLANKER_BATCH_MAX_COUNT, CLANKER_PREPARE_TIMEOUT_MS | Explicit read budget, concurrency, batch count and preparation deadline |
| Next | METADATA_PUBLISHING | PINATA_JWT is required when enabled and rejected when disabled |
| Launcher | BASE_FORK_UPSTREAM_RPC_URL, ANVIL_ORIGIN_ID, ANVIL_CACHE_ROOT | Archive access, provider partition name and absolute cache root |
| Launcher | DEMO_RPC_PORT, DEMO_ANVIL_HOST, DEMO_SERIAL_RPC, DEMO_BASE_PRECOMPILES, ANVIL_INTERNAL_PORT, ANVIL_ACCOUNTS | Match the external RPC port and use distinct ports in serialized mode. Provide at least 20 accounts |
| Launcher | ANVIL_TIMEOUT_MS, ANVIL_RETRIES, ANVIL_RETRY_BACKOFF_MS, ANVIL_STATE_INTERVAL_SECONDS, ANVIL_MAX_PERSISTED_STATES, ANVIL_COMPUTE_UNITS_PER_SECOND | Positive limits and intervals. Zero retries is valid |

Startup reports RPC_URL_MISSING, RPC_URL_INVALID, LEGACY_RPC_VARIABLE or INVALID_SETTING with the offending key. RPC_UNREACHABLE indicates a transport, redirect or response failure. FORK_IDENTITY_MISMATCH means chain, fork or deployment evidence failed verification. INDEX_HISTORY_UNAVAILABLE means the indexed process could not read logs at the pin. The health probe repeats the backend preflight. It cannot guarantee that a running writer has stopped if the node changes.

Some policies remain fixed in code. These include collection cache and retention times, scan budgets, nested operation deadlines, worker refresh cadence and Compose probe schedules. The role schemas do not currently configure those policies.

## Performance checks

Start from the explicit indexed preset environment. Set `DEMO_RPC_POST_WRITE_DELAY_MS` and `DEMO_RPC_READ_CONCURRENCY` even when the direct Anvil profile is selected. The [queue policy](CLANKER-VAULT-DEMO.md) defines the bounds and ordering rules. The population runner uses `RPC_BATCH_STALL_MS` for local provider batching. Initial route validation checks each distinct address at one pinned head in bounded groups and rechecks the block hash before continuing. All trading checks still run.

The example environment retains the previous 400 ms hold and one reader. The smoke command below tests zero delay and two readers on an isolated fork. These settings have yet to demonstrate a faster full launch.

Use a dedicated project ending in `-smoke` and unused ports. This example assumes all other inputs, including the archive provider, are already set. Fresh startup archives the prior state in that project. Keep the same exported settings for verification and shutdown.

```bash
export FUSION_PRESET_PROJECT=fusion-demo-indexed-local-smoke
export FORK_MODE=fresh DEMO_HISTORY=3 DEMO_LIVE_COUNT=0 DEMO_CURATED=0
export DEMO_RPC_PORT=18765 DEMO_APP_PORT=3175 PORT=3175
export RPC_URL=http://127.0.0.1:18765 FRONTEND_URL=http://127.0.0.1:3175
export PUBLIC_APP_ORIGIN="$FRONTEND_URL" FUSION_IDENTITY_ORIGIN="$FRONTEND_URL"
export DEMO_RPC_POST_WRITE_DELAY_MS=0 DEMO_RPC_READ_CONCURRENCY=2
time npm run demo:smoke
npm run demo:preset -- verify
npm run demo:preset -- stop
```

Smoke covers the two leaf portfolios and their nested basket through restart. The normal full preset requires a separate project, 96 originals, 36 curated slots enabled by `DEMO_CURATED=1`, and indexing. Measure the complete fresh command through post-restart verification against the five-minute target. Record any failed or incomplete launches separately. A resumed checkpoint does not count as a fresh run.

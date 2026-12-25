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

Set all ANVIL_* settings in the example explicitly. ANVIL_STATE_INTERVAL_SECONDS controls periodic dumps, ANVIL_PRUNE_HISTORY sets how many recent block states Anvil keeps in memory (older ones are dropped, so `eth_call` and balance reads fail there; blocks, receipts and logs stay available) and ANVIL_COMPUTE_UNITS_PER_SECOND configures Anvil's own provider limiter. Tune these values to the host and provider. Indexed operation may pause during large dumps.

Anvil records a full call trace for every transaction and reads its whole state file into memory at startup, so an untouched file soon needs more memory than the host has. Before starting Anvil, the launcher empties those traces in the file (`scripts/demo/chain-state.cts`). Blocks, transactions, receipts and logs are kept. Tracing a transaction mined before the last start returns nothing, and states before the last start are gone.

The indexed preset validates both save intervals before starting, resuming or restoring a fork. Each must be a positive integer in seconds. The example uses `ANVIL_POPULATION_STATE_INTERVAL_SECONDS=3600` for fresh bootstrap and minting, including curated launches. After population the preset stops the services gracefully, recreates Anvil with `ANVIL_STATE_INTERVAL_SECONDS=300` on the same volumes, recreates the services sharing its network and verifies the saved chain. Resume and restore use the serving interval from startup. A plain container restart retains the previous interval.

Staging Anvil never restarts automatically (`restart: "no"` in `deploy/compose.stage.yaml`). After a crash, an OOM kill or a host reboot it stays stopped, with its exit code, `OOMKilled` flag, finish time and logs intact, until an operator runs the manual restart workflow. Mutations made since its last state save are lost. The host also runs Docker with `live-restore` on and holds the `docker.io` package. On 23 December 2026 the running container's policy was set to `no`. See [no automatic Anvil restart](LIGHTSAIL-DEPLOYMENT.md#no-automatic-anvil-restart).

Longer intervals increase the amount of recent state at risk if Anvil dies before its next successful save. If minting fails, the population interval stays active until shutdown. Stop gracefully and reconcile the journal against the saved chain before attempting more transactions.

The preset stops the servers and Anvil before archiving. It hashes the stopped generation in chunks and publishes its directory by renaming the pending directory. Restore verifies file membership and hashes before moving the current generation. Keep the private directory out of logs and CI artifacts. A pending directory indicates interrupted archival. Preserve it and inspect the source and destination before recovering. Archives created before integrity metadata was introduced cannot be restored by this command. Resume of an active volume requires a pin and the chain, account, funding, deployment and bootstrap files. It does not validate a sealed archive. The catalog volume is independent.

### Staging archive provider exception

Staging forks from Alchemy (`base-mainnet.g.alchemy.com`) but keeps `ANVIL_ORIGIN_ID=base-archive`, the origin ID of the earlier provider. This is a deliberate exception to the rule above. Both providers serve the same finalized Base history at the staging pin, so the existing cache stays valid, and a new ID would force a cold refetch of all pinned state under the Free plan limit. A future provider change is a reviewed code change in [staging-anvil-env.mts](../../scripts/deploy/staging-anvil-env.mts), and that review decides whether the ID changes as well. The stage example sets `ANVIL_COMPUTE_UNITS_PER_SECOND=300`, the Alchemy Free plan throughput. Anvil's default is 330.

The full URL, including the API key in its path, exists only in the GitHub secret `STAGING_BASE_FORK_UPSTREAM_RPC_URL`. The module accepts only `https://base-mainnet.g.alchemy.com/v2/<key>`, with no credentials in the authority, no port, no query and no fragment. Errors carry a stable code and never the value, and logs show only the redacted form `…/v2/<redacted>`. The host's `/opt/base-stock/env/stage/anvil.env` is rendered from the committed stage example. The upstream is the only substitution, and the result must pass the launcher schema. The file is installed from stdin with mode 0600, so the key never appears in a command line. Only the manual Anvil restart workflow (`staging-anvil.yml`, see [Lightsail deployment](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart)) writes it. Application releases neither read nor rewrite it.

## Verification

Run `npm run test:fork-startup` with Docker Compose available. It exercises the startup contract and renders Compose with a synthetic archive URL. It also renders the staging stack with the Caddy ingress overlay, checks that the archive URL reaches only Anvil, and validates `deploy/Caddyfile` offline with the digest-pinned Caddy image. Run `npm run validate` for the repository checks. Follow the [fork scenarios](../testing/FORK-SCENARIOS.md) only on isolated QA state. Verify the fork header and actual receipts, logs, balances and historical reads after replacing the container. Test archive denial separately and record failed requests.

## Startup configuration by owner

The example values are explicit inputs. The application does not copy them into a missing environment. The [catalog schema](../../backend/src/config/env.ts), the [shared and Next schemas](../../packages/fusion-read/src/runtimeConfig.ts) and the [launcher schema](../../scripts/demo/anvil-settings.cts) define numeric bounds. Flags use exactly `0` or `1`.

| Owner | Required settings | Validation |
| --- | --- | --- |
| Both servers | RPC_URL, RPC_REQUEST_TIMEOUT_MS | Local fork origin, timeout in milliseconds from 1 through 120000 |
| Both servers | FUSION_DEPLOYMENT_FILE, FUSION_BASE_FORK_FILE, DEMO_INDEXED_PRESET | Absolute deployment and pin paths, explicit preset flag |
| Both servers | FUSION_IDENTITY_ORIGIN, FUSION_IDENTITY_DIRECTORY | Canonical HTTP or HTTPS origin and accessible absolute directory |
| Both servers (optional) | FUSION_INDEX_DEPLOYMENT_FILE | Absolute path of a companion index deployment. Unset reads the deployment file alone |
| Catalog | CATALOG_HOST, CATALOG_PORT, CATALOG_SHUTDOWN_TIMEOUT_MS | Bind host, valid TCP port, positive [shutdown limit](CATALOG-SERVER.md#start-shutdown-and-crash-policy) |
| Catalog | RPC_BATCH_MAX_COUNT, RPC_BATCH_STALL_MS, ROUTE_POLL_INTERVAL_MS | Positive count and polling interval, nonnegative batch delay |
| Catalog | FUSION_VALUATION_INTERVAL_MS, FUSION_HISTORY_FILE | 15000 through 120000 ms, absolute path with writable parent |
| Catalog | CLANKER_INDEX_ENABLED, FUSION_LOCAL_ROUTE_REGISTRATION | Registration requires indexing. Only enabled indexing accepts CLANKER_INDEX_FILE |
| Catalog (optional) | CATALOG_INDEX_FROM_BLOCK | Integer from the earliest Clanker deployment through the fork pin. Unset indexes the full history. See [index start block](CLANKER-INDEX.md#index-start-block) |
| Both servers (optional) | LOG_LEVEL | `debug`, `info`, `warn` or `error`. Unset logs from `info` up. See logging of the [catalog](CATALOG-SERVER.md#logging) and the [frontend](SPLIT-RUNTIME.md#frontend-logging) |
| Catalog (split only) | APP_ENV | `dev` or `stage`. Requires CATALOG_HOST 127.0.0.1 and an identity origin on 127.0.0.1 (`dev`) or HTTPS (`stage`). See [split runtime](SPLIT-RUNTIME.md) |
| Next | APP_HOST, PORT, PUBLIC_APP_ORIGIN, CATALOG_BACKEND_URL, DEMO_STATE_DIR | Bind host, TCP port, canonical origins, absolute state path. Public and identity origins must agree |
| Next | RPC_READS_PER_MINUTE, RPC_MAX_IN_FLIGHT, CLANKER_BATCH_MAX_COUNT, CLANKER_PREPARE_TIMEOUT_MS | Explicit read budget, concurrency, batch count and preparation deadline |
| Next | METADATA_PUBLISHING | PINATA_JWT is required when enabled and rejected when disabled |
| Launcher | BASE_FORK_UPSTREAM_RPC_URL, ANVIL_ORIGIN_ID, ANVIL_CACHE_ROOT | Archive access, provider partition name and absolute cache root |
| Launcher | DEMO_RPC_PORT, DEMO_ANVIL_HOST, DEMO_SERIAL_RPC, DEMO_BASE_PRECOMPILES, ANVIL_INTERNAL_PORT, ANVIL_ACCOUNTS | Match the external RPC port and use distinct ports in serialized mode. Provide at least 20 accounts |
| Launcher | ANVIL_TIMEOUT_MS, ANVIL_RETRIES, ANVIL_RETRY_BACKOFF_MS, ANVIL_STATE_INTERVAL_SECONDS, ANVIL_PRUNE_HISTORY, ANVIL_COMPUTE_UNITS_PER_SECOND | Positive limits and intervals. Zero retries is valid |
| Indexed preset | ANVIL_POPULATION_STATE_INTERVAL_SECONDS | Required positive integer for the fresh population interval |

Startup reports RPC_URL_MISSING, RPC_URL_INVALID, LEGACY_RPC_VARIABLE or INVALID_SETTING with the offending key. The catalog process prints it as one JSON line on stderr, with `event` set to `config.invalid`, the `code` and the setting's name in `field`, never its value. It loads its settings once at start, so a changed setting needs a restart. The backend keeps the pin it verified at start, so a changed pin file needs a restart too. The backend reports INDEX_START_BELOW_DEPLOYMENTS or INDEX_START_ABOVE_PIN with CATALOG_INDEX_FROM_BLOCK for a start block outside that range. RPC_UNREACHABLE indicates a transport, redirect or response failure. FORK_IDENTITY_MISMATCH means chain, fork or deployment evidence failed verification. INDEX_HISTORY_UNAVAILABLE means the indexed process could not read logs at the pin. The health probe repeats the backend preflight. It cannot guarantee that a running writer has stopped if the node changes.

Some policies remain fixed in code. These include collection cache and retention times, scan budgets, nested operation deadlines, worker refresh cadence and Compose probe schedules. The role schemas do not currently configure those policies.

## Demo population workflows

| Command | Scope | Submission and verification |
|---|---|---|
| `npm run demo:smoke` | Three end-to-end scenarios in an isolated fresh project | Runs the normal transaction client through approval, creation, purchase and receipt tracking. Checks the saved fork after restart. |
| `FORK_MODE=fresh npm run demo:preset` | Full demo with `DEMO_HISTORY=96`, `DEMO_LIVE_COUNT=0` and `DEMO_CURATED=1` | Seeds all 96 originals and 36 curated portfolios through local V6 contract calls. Checks the original cohort before adding curated portfolios, then verifies both cohorts after restart. |
| `npm run demo:preset -- batch` | One release-tagged batch appended to the running preset, tagged with the checked-out commit (clean tree required) | No reset and no Anvil restart. Verifies the existing deployment, tops up the demo wallets, checks the collection's Clanker tokens, then seeds 96 originals and 36 curated portfolios as `D<sha4><serial>` named `… · r<sha7>`. Journal in `/demo/batches/<sha>/`; a rerun resumes. Staging runs the same job after each master release. Writes `/demo/batches/<sha>/manifest.json` (partial if the batch stops early). |
| `npm run demo:preset -- batches [<sha> <sha>]` | Read-only list of the batch manifests on the preset's chain volume, or two batches side by side | Counts by check status, gas, fee and spend totals (unknown values are counted, never zero-filled), and per-serial check differences. SHAs may be unique prefixes of at least seven hex digits. |

The smoke scenarios are Chipmakers (NVDAc and AMDc), Base and Big Tech (AAPLc and AX1) and Tech Basket of Baskets (shares of both confirmed portfolios). This exercises the client programmatically. It does not drive a browser wallet. The full run includes these same three portfolios in the 96 original slots, so it needs no prior smoke data.

The bot decides everything it can from its arguments and environment in `scripts/demo/populate-request.ts`, before it contacts the app or the chain. Direct population seeds history only, so `--seed` without `--live-count 0` stops there. A unit test passes the batch driver's real arguments through the same function.

The direct runner requires the local Anvil fork on chain 31337. Bootstrap funds the demo accounts before deployment. Before each cohort starts, the runner checks that each participating wallet has enough USDC for its remaining spending caps, a positive ETH balance for gas and no pending nonce. A failed check stops that cohort.

Fast V6 creation uses exact-output prices and skips the separate basket purchase, deposit and exit preview. Wallet launches and smoke tests retain the preview. Nested and shared-liquidity trades retain child settlement and ordered execution checks. The runner checks the account, allowance and spending cap, estimates gas and simulates the actual transaction calldata. It submits only at the reviewed head and records the transaction hash before checking its receipt. Curated launches keep their existing creators, artwork, purchases and sales.

### Release batch steps

A release batch runs one step at a time under `scripts/demo/batch/driver.ts` and journals each finished phase in `batch.json`.

1. Reserve the batch at the current head and top up the demo wallets.
2. Run the curated `preflight`: Clanker routes, wallets, artwork and identities. It runs before any launch, because its funding check needs only the topped-up wallets. A failure stops the batch with `BATCH_CLANKER_PREFLIGHT_FAILED` in phase `funded`. By then the batch has written only the top-up and any route registrations.
3. Seed the 96 originals. A failure is `BATCH_ORIGINALS_FAILED`.
4. Seed the 36 curated portfolios. A failure is `BATCH_CURATED_FAILED`. A run that starts at this step repeats the preflight first, because the evidence is valid only for the Anvil instance that produced it. A started curated journal continues with `add`, which checks every route itself.

### Retrying an interrupted step

Within one run, the batch starts an interrupted originals or curated step again, with at most three attempts per step. It waits 5 seconds before the second attempt and 10 before the third. Each attempt continues from the step's journal: it checks the receipts first and launches only what is missing. The preflight isn't retried.

A runner exits with status 75 when a new attempt can succeed. `scripts/demo/batch/interruption.ts` holds the list: connection failures and timeouts, a quote service that didn't answer, and a head that moved because someone else used the fork. A runner killed by the system also counts. Every other failure is final and ends the batch at once. That includes a receipt that contradicts the journal, a transaction whose hash was never recorded, and a refused trade.

Before each retry the batch checks the fork. If its start block is no longer canonical, it reports `BATCH_FORK_CHANGED`. If Anvil restarted since the step began, it stops with the step's own code, because the latest blocks may be lost. A stopped batch doesn't retry. A new run for the same commit gets three new attempts.

### Stopping a run, and its locks

Three lock files keep a second writer off the fork: `batches/active.lock` (the batch), `batches/<sha>/runner.lock` (its curated runner) and `runner.lock` in the population directory (the originals, and the curated runner of a fresh preset). `scripts/demo/run-lock.ts` owns all three.

On SIGTERM or SIGINT, the batch passes SIGTERM to the running child, waits for it, removes the locks and reports `BATCH_INTERRUPTED`. A runner finishes and journals the block it has in flight, and starts no other. The originals' last read-only verification pass can't be cut short, so a stop during it may end in SIGKILL.

SIGKILL leaves the files behind. Each run is a new container on a shared volume, so the process number in a lock file proves nothing. While a run holds a lock, a helper process also holds a kernel lock (`flock`) on the file's directory. The kernel drops it when the owner is gone, and every container on the host sees it. The batch's children share its lock, so it lasts until the last of them ends.

| Lock file | Kernel lock | Next run |
|---|---|---|
| Any | Held | Refuses. The batch reports `BATCH_ALREADY_ACTIVE`. |
| Written under a kernel lock | Free | Recovers the lock, logs that it did, and continues from the journal. |
| Written by an earlier version, unreadable, or written where `flock` is missing | Free | Refuses. The batch reports `BATCH_LOCK_UNPROVEN`. |

For the last case, confirm that no runner is working on the volume, then remove the file. `flock` comes with util-linux, which the Debian image includes. Without it (macOS, for example) the lock files still exclude other runs, but a forced stop always needs that manual step. The volume must be local to one host.

### Fast seed stages

1. For a fresh curated preset, verify artwork, identities, wallets, nested simulation support and all 11 Clanker routes before minting originals. Route registration uses one verifier wallet and its own journal in `curated/preflight`. Registration can write to the fork. An unavailable route stops the run before portfolio creation.
2. Use Multicall3 at a pinned head for stock metadata and the deployed executor's stock mappings. Match each pool to the fixed catalog. Only these static values are shared for the lifetime of a seed client. Reprice trades at each new head.
3. Within each cohort, approve the sum of outstanding creation caps for each creator. Create leaves before parents. The default cohorts contain 95 original leaves and one parent, then 28 curated leaves and eight parents. Each cohort has a separate verification boundary.
4. Confirm each creation, clear residual factory allowances, approve individual vaults, then run purchases in order per vault. Curated sales run after purchases, with partial sales before full exits. Remaining curated positions keep their sale previews.
5. Verify receipts, holder balances, collateral, metadata and historical blocks. The first two showcase addresses are verified before checking their parent. Fresh fast runs pause background indexing and route registration after preflight. The serving restart brings both back. Smoke and resume keep the normal indexed services.

During fast population, artwork, funding and fixed catalog checks can overlap. The runner validates existing route evidence concurrently, then rechecks each digest before calling the write-capable registration endpoint in sequence. Only independent basket legs run concurrently. The seed provider limits outstanding pinned contract calls with `DEMO_RPC_READ_CONCURRENCY`, shares identical in-flight requests and separates pinned calls from known unpinned reads before sending HTTP batches. Wallet review and ordered child simulations retain their existing sequencing.

The seed client reuses complete market reads for the same head, vault, account and nesting mode. Exact-output stock quotes also require the same pool and raw amount. A changed head requires fresh pricing. Results return in basket order even when calls complete out of order.

Each stage fills blocks up to `DEMO_RPC_READ_CONCURRENCY`. Disjoint stock routes can share a block. Nested recipes reserve all their child pools. Clanker paths share a conservative lock because intermediate liquidity may overlap. If the sum of gas limits exceeds the block limit, submit the longest reviewed prefix that fits and reprice the suffix at the next head. An individually oversized call stops the group before submission.

The runner requires an idle, automining Anvil fork with no other writers. It prepares calls concurrently, checks the head again, pauses automining and submits per-wallet nonce sequences concurrently across wallets. Each intent and returned hash goes to disk before the next submission from that wallet. Trade blocks retain the reviewed timestamp because fees can change with time. Stock fees can also change with the block number, so the seed client runs stock quotes and the final simulation as the next block, on the reviewed state and at the reviewed timestamp. Ordered child simulations still run as the reviewed block. Approval blocks advance by one second. After mining one block the runner restores automining, checks the block membership and reconciles the aggregate wallet change and each receipt's transfers. Immediate verification reuses the parent block, mined transactions and settlement transfer logs within one batch. Recovery and post-restart verification fetch fresh evidence. Any discrepancy stops population. No submission is automatically retried. A release batch may start an [interrupted step](#retrying-an-interrupted-step) again, and that step reads its journal before it submits anything new.

### Reusable snapshots

Fresh presets write `preset-v1.sha256` before bootstrap. The digest covers the Base Anvil binary, scenario settings, wallet and funding definitions, stock catalog, deployment inputs, recipe sources and artwork manifests. The generation seal covers this digest alongside the fork pin, deployment, balances and transaction journals. Keep the same checkout and identity origin when reusing a snapshot. A change to the hashed source files, even formatting, can require a new generation.

Restore checks compatibility before stopping the active stack. A missing or different digest raises `PRESET_MISMATCH`. Legacy active volumes can still resume. To recover an older sealed backup without this digest, use its original launcher in an isolated project. Preserve a copy before upgrading.

A successful fresh fast run saves a sealed generation in `/demo/checkpoints/<id>` while Anvil and both web services are stopped. It then starts the serving configuration and repeats verification. Use `npm run demo:preset -- snapshot` to check and save a running demo. Keep the project, fork settings and scenario unchanged. Allow disk space for the state dump and an additional copy. The fork cache stays in its own volume. A snapshot still needs the configured archive provider for uncached state.

`npm run demo:preset -- restore <id>` checks the seal, stages a copy, archives the current state, activates the copy and verifies the deployment without running population. It leaves the source snapshot intact. If restoring a partial checkpoint, verification can fail. Inspect its journal before explicitly resuming.

If interrupted, preserve the volume and journal. Reconcile pending writes against the canonical transaction and saved review before proceeding. A fresh run archives the old generation. Use `npm run demo:preset -- resume` for a saved generation and `npm run demo:preset -- curated-add` for incomplete curated activity after resolving pending operations.

## Performance checks

Start from the explicit indexed preset environment. Set `DEMO_RPC_POST_WRITE_DELAY_MS` and `DEMO_RPC_READ_CONCURRENCY` even when the direct Anvil profile is selected. The [queue policy](CLANKER-VAULT-DEMO.md) defines the bounds and ordering rules. The population runner uses `RPC_BATCH_STALL_MS` for local provider batching. Initial route validation checks each distinct address at one pinned head in bounded groups and rechecks the block hash before continuing. All trading checks still run.

The example environment allows eight concurrent pinned read requests and retains the 400 ms hold. The smoke command below tests zero delay on an isolated fork. The limit applies to eligible HTTP requests. A JSON-RPC batch consumes one slot and a batch containing an unpinned method such as `eth_chainId` runs exclusively.

Use a dedicated project ending in `-smoke` and unused ports. This example assumes all other inputs, including the archive provider, are already set. Fresh startup archives the prior state in that project. Keep the same exported settings for verification and shutdown.

```bash
export FUSION_PRESET_PROJECT=fusion-demo-indexed-local-smoke
export FORK_MODE=fresh DEMO_HISTORY=3 DEMO_LIVE_COUNT=0 DEMO_CURATED=0
export DEMO_RPC_PORT=18765 DEMO_APP_PORT=3175 PORT=3175
export RPC_URL=http://127.0.0.1:18765 FRONTEND_URL=http://127.0.0.1:3175
export PUBLIC_APP_ORIGIN="$FRONTEND_URL" FUSION_IDENTITY_ORIGIN="$FRONTEND_URL"
export DEMO_RPC_POST_WRITE_DELAY_MS=0 DEMO_RPC_READ_CONCURRENCY=8
time npm run demo:smoke
npm run demo:preset -- verify
npm run demo:preset -- stop
```

Smoke covers the two leaf portfolios and their nested basket through restart. The normal full preset requires a separate project, 96 originals, 36 curated slots enabled by `DEMO_CURATED=1`, and indexing. Measure the complete fresh command through post-restart verification against the five-minute target. Record any failed or incomplete launches separately. A resumed checkpoint does not count as a fresh run.

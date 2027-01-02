# Fork runtime

The root demo and [split development](SPLIT-RUNTIME.md) share the indexed
Compose services. The only host listeners for a root demo are the app at
`http://127.0.0.1:3000` and the restricted wallet at `http://127.0.0.1:8546`.
Use the exact app origin for wallet recovery and uploads. The public demo keys
are for disposable funds only. Keep the chain ID, account, network, deployment
and transaction review checks in place.

## Migrating a deployment

1. Run `npm run setup` with Node 22–24, Docker on Linux amd64 and current Compose
   with `include` and `!override` support. Install curl and tar. Compare the
   ignored root `.env` with [.env.example](../../.env.example). Copy the example
   only if the file is absent. Never replace existing provider credentials.
2. Choose a new `FUSION_PRESET_PROJECT` such as `fusion-demo-indexed-personal`.
   Use the same `COMPOSE_PROJECT_NAME` for manual inspection. The preset
   explicitly selects the former. The split development project is reserved.
   Only one stack can bind port 8546. Set `DEMO_APP_PORT` and
   `FUSION_IDENTITY_ORIGIN` together when changing the app port.
3. Set an archive-capable `BASE_FORK_UPSTREAM_RPC_URL` for Anvil. For indexed
   launches use a separate read-only `PONDER_BASE_RPC_URL` with
   `CLANKER_INDEX_ENABLED=1` and `CLANKER_BACKFILL_HOURS=1`.
   The fork verifier enforces the same time window as Ponder.
   With `CLANKER_INDEX_ENABLED=0`, the launcher omits the Base source and
   its credentials. Stocks and local vault history still work.
4. On a new project use `FORK_MODE=fresh npm run demo:preset`. To start and
   supervise in the foreground use `npm run demo:local`. It resumes a saved
   project automatically. Both require Compose to isolate the API from node
   transports. A bare `docker compose up` skips the startup checks.
5. Store the generated mode-0600 `.demo-local/<project>.env` privately with
   backups. It contains five distinct database passwords and the dev service
   token. Missing or unsafe credentials block startup of a saved project.
   `npm run demo:preset -- stop` still works if a provider or credential is unavailable.
6. Use `npm run demo:preset -- resume` for saved indexed projects. Run
   `npm run demo:preset -- verify` after startup. Compare the deployment,
   fork pin, current balances and canonical receipts before signing.
   `sh docker/demo.sh reset` deletes the selected project's volumes.
   Only use it for deliberately discarded test data.

### Importing a legacy indexed demo

Keep the original stopped project and a verified backup. An old project
containing `demo-state`, `demo-metadata` or `demo-catalog` volumes cannot
be started in place. Never copy the old catalog into the indexed services.
For a populated release, use the [valuation import](VALUATION-IMPORT.md)
and [cutover procedure](INDEXER-CUTOVER.md) before switching traffic.

For a disposable rehearsal, restore a copy of the stopped `demo-state`
contents into the new project's `<project>_chain` volume and `demo-metadata`
into `<project>_identity`. A copy of `fork-cache` may be restored as
`<project>_cache`. Use matching Compose project and volume labels.
On the **copies only**, make the chain and cache contents accessible to
UID 10002 and metadata to UID 10001. Keep all manifests, seals, journals,
receipts and account files intact. Verify ownership, file inventories and
hashes against the backup. Use the original scenario settings and origin.

Run `npm run demo:preset -- import` once with that new project selected.
It accepts only the copied volumes above, creates the local database and
credentials and requires the existing deployment to pass verification.
It never seeds or tops up a copied fork. This command rebuilds chain evidence
and does not import historical valuation marks. Use `resume` thereafter.
If a project already has database or operations state, restore the matching
set together. An incomplete set cannot initialize a replacement database.

## Persistence and recovery

Anvil stores local mutations in the chain state file. Remote fork storage is separate. The launcher sets a dedicated HOME under ANVIL_CACHE_ROOT, partitioned by the binary build, Base mode, source chain, pin and ANVIL_ORIGIN_ID. Assign a new nonsecret origin ID when switching providers. Use separate writable roots for concurrent processes. The Compose cache volume survives container replacement. A warm cache still requires archive access during startup.

Set all ANVIL_* settings in the example explicitly. ANVIL_STATE_INTERVAL_SECONDS controls periodic dumps, ANVIL_PRUNE_HISTORY sets how many recent block states Anvil keeps in memory (older ones are dropped, so `eth_call` and balance reads fail there; blocks, receipts and logs stay available) and ANVIL_COMPUTE_UNITS_PER_SECOND configures Anvil's own provider limiter. Tune these values to the host and provider. Indexed operation may pause during large dumps.

Anvil records a full call trace for every transaction and reads its whole state file into memory at startup, so an untouched file soon needs more memory than the host has. Before starting Anvil, the launcher empties those traces in the file (`scripts/demo/chain-state.cts`). Blocks, transactions, receipts and logs are kept. Tracing a transaction mined before the last start returns nothing, and states before the last start are gone.

The indexed preset validates both save intervals before starting, resuming or restoring a fork. Each must be a positive integer in seconds. The example uses `ANVIL_POPULATION_STATE_INTERVAL_SECONDS=3600` for fresh bootstrap and minting, including curated launches. After population the preset stops the services gracefully, recreates Anvil with `ANVIL_STATE_INTERVAL_SECONDS=300` on the same volumes, recreates the services sharing its network and verifies the saved chain. Resume and restore use the serving interval from startup. A plain container restart retains the previous interval.

Staging Anvil never restarts automatically (`restart: "no"` in `deploy/compose.stage.yaml`). After a crash, an OOM kill or a host reboot it stays stopped, with its exit code, `OOMKilled` flag, finish time and logs intact, until an operator runs the manual restart workflow. Mutations made since its last state save are lost. The host also runs Docker with `live-restore` on and holds the `docker.io` package. On 23 December 2026 the running container's policy was set to `no`. See [no automatic Anvil restart](LIGHTSAIL-DEPLOYMENT.md#no-automatic-anvil-restart).

Longer intervals increase the amount of recent state at risk if Anvil dies before its next successful save. If minting fails, the population interval stays active until shutdown. Stop gracefully and reconcile the journal against the saved chain before attempting more transactions.

The preset stops the servers and Anvil before archiving. It hashes the stopped generation in chunks and publishes its directory by renaming the pending directory. Restore verifies file membership and hashes before moving the current generation. Keep the private directory out of logs and CI artifacts. A pending directory indicates interrupted archival. Preserve it and inspect the source and destination before recovering. Archives created before integrity metadata was introduced cannot be restored by this command. Resume of an active volume requires a pin and the chain, account, funding, deployment and bootstrap files. It does not validate a sealed archive. The seal covers the chain volume. It is not a database backup. Stop the
stack and preserve PostgreSQL, metadata, launcher operations, the chain
and private credentials as a matched set before a recovery drill.

### Staging archive provider exception

Staging forks from Alchemy (`base-mainnet.g.alchemy.com`) but keeps `ANVIL_ORIGIN_ID=base-archive`, the origin ID of the earlier provider. This is a deliberate exception to the rule above. Both providers serve the same finalized Base history at the staging pin, so the existing cache stays valid, and a new ID would force a cold refetch of all pinned state under the Free plan limit. A future provider change is a reviewed code change in [staging-anvil-env.mts](../../scripts/deploy/staging-anvil-env.mts), and that review decides whether the ID changes as well. The stage example sets `ANVIL_COMPUTE_UNITS_PER_SECOND=300`, the Alchemy Free plan throughput. Anvil's default is 330.

The full URL, including the API key in its path, exists only in the GitHub secret `STAGING_BASE_FORK_UPSTREAM_RPC_URL`. The module accepts only `https://base-mainnet.g.alchemy.com/v2/<key>`, with no credentials in the authority, no port, no query and no fragment. Errors carry a stable code and never the value, and logs show only the redacted form `…/v2/<redacted>`. The host's `/opt/base-stock/env/stage/anvil.env` is rendered from the committed stage example. The upstream is the only substitution, and the result must pass the launcher schema. The file is installed from stdin with mode 0600, so the key never appears in a command line. Only the manual Anvil restart workflow (`staging-anvil.yml`, see [Lightsail deployment](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart)) writes it. Application releases neither read nor rewrite it.

## Verification

`npm run test:tooling` renders the root Compose services with synthetic
credentials, checks startup and recovery choices and exercises the local
queue. `npm run test:fork-startup` and `npm run test:split` check the
deployment and service interfaces. Use isolated state for the
[populated fork demo](../testing/FORK-SCENARIOS.md). Verify the header,
receipts, logs, balances and historical reads after replacing Anvil.

## Startup configuration by owner

The root [Compose file](../../compose.yaml) includes the development topology
and a [demo override](../../docker/demo-preset.compose.yaml). It reads only
checked-in role templates. Private split dev files stay separate.

| Owner | Inputs and role |
| --- | --- |
| Launcher | Validates `ENV=DEV`, project, fork mode, archive URLs, population controls and save intervals. Installs and migrates PostgreSQL 16 under separate roles. |
| Anvil | Checks the pinned Base hash and historical USDC state. Only its network namespace reaches raw Anvil on 18567 and the bounded queue on 8545. The restricted wallet binds the wallet interface on 8546 and requires a matching runtime proof. |
| Bootstrap and provision | Check accounts, funding, pinned deployment, executor and implementation. Only provision writes the sanitized binding consumed by the reader, Ponder and API. |
| Ponder | Uses the private queue and optional bounded Base source. Publishes local progress, events and SQL on a private interface. |
| Reader | Uses the private queue and its database role for verified heads, valuations and read-only execution checks. `FUSION_VALUATION_INTERVAL_MS` controls valuation frequency. |
| Publisher | Checks the local stream head and publishes the generation's chain views before the API starts. |
| Fusion API | Reads Ponder SQL and PostgreSQL through isolated networks. Uses local health and dedicated restricted sockets. Only the API writes uploaded metadata. No node settings, signer or fork-state mount. |
| Frontend | Uses the dev service token to reach `http://backend:3001` and sends validated read requests to the restricted wallet interface. The browser receives the host's loopback wallet URL. |

Each Anvil boot selects a new physical Ponder schema and index generation.
A healthy node alone cannot admit wallet traffic. Failure to verify the
deployment, publish the correct views or establish API health stops startup.
The previous database generation is retained. Monitor disk use on repeated
rebuilds and back up the database before retiring old data.

## Demo population workflows

| Command | Scope | Submission and verification |
|---|---|---|
| `npm run demo:smoke` | Three end-to-end scenarios in an isolated fresh project | Runs the normal transaction client through approval, creation, purchase and receipt tracking. Checks the saved fork after restart. |
| `FORK_MODE=fresh npm run demo:preset` | Full demo with `DEMO_HISTORY=96`, `DEMO_LIVE_COUNT=0` and `DEMO_CURATED=1` | Seeds all 96 originals and 17 curated portfolios through local vault contract calls. Checks the original cohort before adding curated portfolios, then verifies both cohorts after restart. |
| `npm run demo:preset -- batch` | One release-tagged batch appended to the running preset, tagged with the checked-out commit (clean tree required) | No reset and no Anvil restart. Verifies the existing deployment, tops up the demo wallets, then seeds 96 originals and 17 curated portfolios as `D<sha4><serial>` named `… · r<sha7>`. Journal in `/demo/batches/<sha>/`; a rerun resumes. Staging runs the same job after each master release. Writes `/demo/batches/<sha>/manifest.json` (partial if the batch stops early). |
| `npm run demo:preset -- batches [<sha> <sha>]` | Read-only list of the batch manifests on the preset's chain volume, or two batches side by side | Counts by check status, gas, fee and spend totals (unknown values are counted, never zero-filled), and per-serial check differences. SHAs may be unique prefixes of at least seven hex digits. |

The smoke scenarios are Chipmakers (NVDAc and AMDc), Big Tech (AAPLc and MSFTc) and Tech Basket of Baskets (shares of both confirmed portfolios). This exercises the client programmatically. It does not drive a browser wallet. The full run includes these same three portfolios in the 96 original slots, so it needs no prior smoke data.

The bot decides everything it can from its arguments and environment in `scripts/demo/populate-request.ts`, before it contacts the app or the chain. Direct population seeds history only, so `--seed` without `--live-count 0` stops there. A unit test passes the batch driver's real arguments through the same function.

The direct runner requires the local Anvil fork on chain 31337. Bootstrap funds the demo accounts before deployment. Before each cohort starts, the runner checks that each participating wallet has enough USDC for its remaining spending caps, a positive ETH balance for gas and no pending nonce. A failed check stops that cohort.

Fast vault creation uses exact-output prices and skips the separate basket purchase, deposit and exit preview. Wallet launches and smoke tests retain the preview. Nested and shared-liquidity trades retain child settlement and ordered execution checks. The runner checks the account, allowance and spending cap, estimates gas and simulates the actual transaction calldata. It submits only at the reviewed head and records the transaction hash before checking its receipt. Curated launches keep their existing creators, artwork, purchases and sales.

### Release batch steps

A release batch runs one step at a time under `scripts/demo/batch/driver.ts` and journals each finished phase in `batch.json`.

1. Reserve the batch at the current head and top up the demo wallets.
2. Seed the 96 originals. A failure is `BATCH_ORIGINALS_FAILED`.
3. Seed the 17 curated portfolios. A failure is `BATCH_CURATED_FAILED`.
   The original 36-slot naming allocation remains reserved. Each active
   serial is the number of originals plus the original recipe ID. Retired
   IDs leave gaps. Never resume a signed batch with a different fingerprint.

### Retrying an interrupted step

Within one run, the batch starts an interrupted originals or curated step again, with at most three attempts per step. It waits 5 seconds before the second attempt and 10 before the third. Each attempt continues from the step's journal: it checks the receipts first and launches only what is missing.

A runner exits with status 75 when a new attempt can succeed. `scripts/demo/batch/interruption.ts` holds the list: connection failures and timeouts, a quote service that didn't answer, and a head that moved because someone else used the fork. A runner killed by the system also counts. Every other failure is final and ends the batch at once. That includes a receipt that contradicts the journal, a transaction whose hash was never recorded, and a refused trade.

Before each retry the batch checks the fork. If its start block is no longer canonical, it reports `BATCH_FORK_CHANGED`. If Anvil restarted since the step began, it stops with the step's own code, because the latest blocks may be lost. A stopped batch doesn't retry. A new run for the same commit gets three new attempts.

For the public block comparison, the runner reads the same height up to 30
times when a block or hash is missing or the gateway returns 502, 503 or 504.
Exit 76 preserves `APP_BLOCK_UNAVAILABLE`. A new attempt uses the same journal
and the existing instance and fork checks. Exit 77 preserves
`APP_FORK_MISMATCH` and stops on a conflicting hash immediately. Both codes
reach the final batch summary even when child stderr remains on the host.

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

### Pausing public submissions

On staging, visitors share the fork with the batch. The lock files don't stop them, so the batch also holds the wallet gate in `scripts/demo/wallet-gate.cts`. It takes the gate after its lock and before it reserves anything. It releases the gate when the last phase ends, before it writes the manifest. A completed batch and a local batch don't use the gate.

The batch holds one open `PUT /wallet-gate` request on the private queue at 8545. It needs no credential, because only Anvil's network namespace reaches that port. The gate has three effects:

- The restricted wallet listener on 8546 refuses new `eth_sendRawTransaction` calls at once. The wallet gets a JSON-RPC error saying that nothing was submitted.
- The queue answers the request only after every submission it had already accepted has settled, including one whose wallet has disconnected. The batch waits at most two minutes.
- Public reads, the batch's own writes on 8545 and private route registration continue.

The gate lasts as long as that connection. If the job is killed or its container is removed, the kernel closes the connection and submissions reopen. There is no file or timer to clean up.

| Code | Meaning |
|---|---|
| `BATCH_WALLET_GATE_UNAVAILABLE` | The gate was not granted. The run wrote nothing. Usually the running Anvil was started by a version without the gate; restart it with the current image. |
| `BATCH_WALLET_GATE_LOST` | The connection ended during the batch, for example because Anvil stopped. The batch stops its runner as it does for SIGTERM. Run it again to continue. |
| `BATCH_INTERRUPTED` | The batch was stopped, possibly while it waited for the gate. |

A transaction that Anvil accepted earlier but could not mine, because its nonce is ahead, stays in Anvil's pool. It can still be mined during a batch.

### Fast seed stages

1. Verify the AAPLc and MSFTc stock inputs at the pin before funding and
   deployment. No Clanker registration or signature is part of seeding.
2. Use Multicall3 at a pinned head for stock metadata and the deployed executor's stock mappings. Match each pool to the fixed catalog. Only these static values are shared for the lifetime of a seed client. Reprice trades at each new head.
3. Within each cohort, approve the sum of outstanding creation caps for each creator. Create leaves before parents. The default cohorts contain 95 original leaves and one parent, then 16 curated leaves and one parent. Each cohort has a separate verification boundary.
4. Confirm each creation, clear residual factory allowances, approve individual vaults, then run purchases in order per vault. Curated sales run after purchases, with partial sales before full exits. Remaining curated positions keep their sale previews.
5. Verify receipts, holder balances, collateral, metadata and historical blocks. The first two showcase addresses are verified before checking their parent. The reader and Ponder remain available throughout seeding and restart with the serving configuration.

During fast population, artwork, funding and fixed catalog checks can overlap. Only independent basket legs run concurrently. The seed provider limits outstanding pinned contract calls with `DEMO_RPC_READ_CONCURRENCY`, shares identical in-flight requests and separates pinned calls from known unpinned reads before sending HTTP batches. Wallet review and ordered child simulations retain their existing sequencing.

The seed client reuses complete market reads for the same head, vault, account and nesting mode. Exact-output stock quotes also require the same pool and raw amount. A changed head requires fresh pricing. Results return in basket order even when calls complete out of order.

Each stage fills blocks up to `DEMO_RPC_READ_CONCURRENCY`. Disjoint stock routes can share a block. Nested recipes reserve all their child pools. If the sum of gas limits exceeds the block limit, submit the longest reviewed prefix that fits and reprice the suffix at the next head. An individually oversized call stops the group before submission.

The runner requires an idle, automining Anvil fork with no other writers. It prepares calls concurrently, checks the head again, pauses automining and submits per-wallet nonce sequences concurrently across wallets. Each intent and returned hash goes to disk before the next submission from that wallet. Trade blocks retain the reviewed timestamp because fees can change with time. Stock fees can also change with the block number, so the seed client runs stock quotes and the final simulation as the next block, on the reviewed state and at the reviewed timestamp. Ordered child simulations still run as the reviewed block. Approval blocks advance by one second. After mining one block the runner restores automining, checks the block membership and reconciles the aggregate wallet change and each receipt's transfers. Immediate verification reuses the parent block, mined transactions and settlement transfer logs within one batch. Recovery and post-restart verification fetch fresh evidence. Any discrepancy stops population. No submission is automatically retried. A release batch may start an [interrupted step](#retrying-an-interrupted-step) again, and that step reads its journal before it submits anything new.

### Reusable snapshots

Fresh presets write `preset-v1.sha256` before bootstrap. The digest covers the Base Anvil binary, scenario settings, wallet and funding definitions, stock catalog, deployment inputs, recipe sources and artwork manifests. The generation seal covers this digest alongside the fork pin, deployment, balances and transaction journals. Keep the same checkout and identity origin when reusing a snapshot. A change to the hashed source files, even formatting, can require a new generation.

Restore checks compatibility before stopping the active stack. A missing or different digest raises `PRESET_MISMATCH`. Legacy active volumes can still resume. To recover an older sealed backup without this digest, use its original launcher in an isolated project. Preserve a copy before upgrading.

A successful fresh fast run saves a sealed generation in `/demo/checkpoints/<id>` while Anvil and both web services are stopped. It then starts the serving configuration and repeats verification. Use `npm run demo:preset -- snapshot` to check and save a running demo. Keep the project, fork settings and scenario unchanged. Allow disk space for the state dump and an additional copy. The fork cache stays in its own volume. A snapshot still needs the configured archive provider for uncached state.

`npm run demo:preset -- restore <id>` checks the seal, stages a copy, archives the current state, activates the copy and verifies the deployment without running population. It leaves the source snapshot intact. If restoring a partial checkpoint, verification can fail. Inspect its journal before explicitly resuming.

If interrupted, preserve the volume and journal. Reconcile pending writes against the canonical transaction and saved review before proceeding. A fresh run archives the old generation. Use `npm run demo:preset -- resume` for a saved generation and `npm run demo:preset -- curated-add` for incomplete curated activity after resolving pending operations.

## Performance checks

Start from the explicit indexed preset environment. Set `DEMO_RPC_POST_WRITE_DELAY_MS` and `DEMO_RPC_READ_CONCURRENCY`. The [queue policy](CLANKER-VAULT-DEMO.md) defines the bounds and ordering rules. The population runner uses `RPC_BATCH_STALL_MS` for local provider batching. All trading checks still run.

The example environment allows eight concurrent pinned read requests and retains the 400 ms hold. The smoke command below tests zero delay on an isolated fork. The limit applies to eligible HTTP requests. A JSON-RPC batch consumes one slot and a batch containing an unpinned method such as `eth_chainId` runs exclusively.

Use a dedicated project ending in `-smoke` and free the wallet port first. This example assumes all other inputs, including the archive provider, are already set. Fresh startup archives the prior state in that project. Keep the same exported settings for verification and shutdown.

```bash
export FUSION_PRESET_PROJECT=fusion-demo-indexed-local-smoke
export FORK_MODE=fresh DEMO_HISTORY=3 DEMO_LIVE_COUNT=0 DEMO_CURATED=0
export DEMO_APP_PORT=3175 FUSION_IDENTITY_ORIGIN=http://127.0.0.1:3175
export CLANKER_INDEX_ENABLED=0
export DEMO_RPC_POST_WRITE_DELAY_MS=0 DEMO_RPC_READ_CONCURRENCY=8
time npm run demo:smoke
npm run demo:preset -- verify
npm run demo:preset -- stop
```

Smoke covers the two leaf portfolios and their nested basket through restart. The normal full preset requires a separate project, 96 originals, 17 curated slots enabled by `DEMO_CURATED=1` and a verified local index. Measure the complete fresh command through post-restart verification against the five-minute target. Record any failed or incomplete launches separately. A resumed checkpoint does not count as a fresh run.

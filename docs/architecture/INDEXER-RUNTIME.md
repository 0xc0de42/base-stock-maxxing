# Private Fusion indexing runtime

The [Fusion server](../../backend/src/indexing/main.ts) reads scoped PostgreSQL evidence and subscribes to Ponder. The [V5 recovery fixture](../../tests/integration/indexer.test.mts) exercises those dependencies on an isolated fork. The [fork runtime](FORK-RUNTIME.md) owns the wallet and local queue. Changes on the feature branch do not change a running staging deployment.

## Run the isolated V5 fixture

Use Node 22 (at least 22.12) or Node 24, Anvil on `PATH` (CI uses Foundry v1.5.1) and a local Docker daemon at `/var/run/docker.sock`. On a fresh checkout, install dependencies with `npm run setup`. Run the following from the repository root.

```sh
docker --host=unix:///var/run/docker.sock pull postgres:16-bookworm
npm run compile
npm run build:indexer
npm run build:reader
npm run build:migrator
npm run build:backend
npm run test:indexer
npm run test:indexer:db
npm run test:indexer:integration
npm run test:indexer:reader
npm run test:indexer:replay
npm run test:indexer:wallet
npm run test:indexer:registration
npm run test:indexer:launches
npm run test:split
```

The unit tests include loopback HTTP fixtures. The database tests use synthetic chain rows to check PostgreSQL permissions, publication and recovery. The integration test starts a fresh Anvil chain (31337), Ponder and separate Fusion workers. PostgreSQL 16 uses a disposable container, generated credentials and a temporary in-memory data directory. Listeners bind to loopback on assigned ports. Test teardown stops the children and removes the database. No operator configuration or fork credentials are required.

The fixture deploys the V5 factory directly with test tokens and a mock executor. Ponder checks the deployment block and receipt, then indexes each vault creation and its initial deposit from the same receipt. The test independently compares both logs, the vault address, `98 × 10^18` raw shares and `100 × 10^6` raw USDC. Each block, including an empty one, gets a checkpoint. After `/ready` succeeds, the fixture waits for the SQL `stream_head` hash to match the expected Anvil block. Publication checks that boundary against the candidate checkpoint in the same transaction that switches the views.

## Rehearse an isolated release

The [Compose fixture](../../tests/integration/indexer-stack.mts) runs against the local Linux amd64 Docker daemon. It uses OpenSSL for the staging certificate and downloads a checksum-verified Base Anvil binary if the demo cache is empty. Prepare the local images and run each profile from the repository root.

```sh
export DOCKER_HOST=unix:///var/run/docker.sock
docker pull postgres:16-bookworm
docker pull "$(awk '/image: caddy@/ {print $2}' deploy/compose.ingress.yaml)"
docker build -f docker/Dockerfile -t fusion-disposable-release:local .
node --import ./scripts/register.mjs tests/integration/indexer-stack.mts demo
node --import ./scripts/register.mjs tests/integration/indexer-stack.mts dev
node --import ./scripts/register.mjs tests/integration/indexer-stack.mts stage
```

If the daemon has exhausted its default network pools, append the prefix of an unused private /24, such as `10.249.205.`, to one invocation. The fixture reserves four /28 networks within it.

Each invocation creates a unique project with generated credentials, no published ports and fresh volumes. A [synthetic upstream and V5 deployment](../../tests/helpers/indexer-stack-fork.mts) replace the archive and funded demo bootstrap. The test checks the wallet chain, API authentication, Base coverage and verifier readiness. The dev and demo profiles also check the Next.js configuration. Staging exercises Caddy over local TLS, reaches the private API through the application and restarts the pruned fork in a new index generation. The deployment and verified head must match. Teardown removes only that project's volumes. The [populated recovery drill](INDEXER-CUTOVER.md) still requires the matched operator checkpoint and history.

## Check recovery evidence

Inspect `test-results/indexer-migration/recovery.json` after a successful integration run. The test writes snapshots incrementally and reuses the path. A failed run can leave partial or older evidence. The report records commands, the actual Node, Anvil, PostgreSQL and viem versions, the pinned Ponder and `@ponder/client` versions (both 0.18.10), deployment and checkpoint hashes, event IDs, cursors, jobs and visible effects.

- In `g1`, the first vault yields one completed metadata job for `Stock Basket` (`STOK`). After downtime and lease expiry, two completed jobs and two effects survive two idle restarts. Check the cursor hash against the expected block.
- A same-height replacement changes the hash and advances the rewind epoch. The orphan must disappear from `fusion_app.canonical_token_enrichment` even before reconciliation. Cancelled jobs remain in the total count. Compare completed event IDs with visible effects.
- A crash before commit leaves the replacement unscheduled. A crash after commit leaves a pending job and the advanced cursor. Two consumers resume that job with one stored effect. Late completions cannot restore an orphan.
- Check the lost notification, reconnect, cancelled drain and live-query HTTP 503 during backfill. Bounded replay restarts `g2`, then rebuilds in `g3`. Both stop at the configured block and reproduce the same canonical effects.

## Consumer and database boundary

Each [consumer](../../backend/src/indexing/consumer.ts) handles one scope and physical generation for stream `local`, consumer `fusion`. It subscribes to progress over SSE and immediately reads SQL over HTTP. Notifications trigger reconciliation. Pages default to 64 rows and finish the last transaction up to a 256-row transaction limit. Defaults are 60 seconds between subscription renewals, 5 seconds each for reads and shutdown, 15 seconds per job lease and five attempts. The fixture uses one-row pages and shortens selected timers to exercise failures.

During backfill, `/sql/db` can return a shorter history while `/sql/live` returns 503. Before rewinding, Fusion requires HTTP 200 from `/ready`, reads the head again and rechecks the published chain and locked cursor. A failed readiness check preserves the cursor and jobs.

The [publisher](../../packages/indexer/db/migrate.ts) gives `migrator` access to named columns on Ponder-owned tables. The `fusion` and `chain_reader` logins can select from `chain_v1` views restricted to the published scope, generation and stream. Fusion has no direct grants on physical chain or private sync tables. It commits job intents, rewind anchors and cursor progress together in `fusion_app`. The cursor acknowledges scheduled work. Use the canonical view for completed metadata.

The test worker restricts Node TCP connections to its PostgreSQL and Ponder endpoints. It reads indexed names and symbols without fetching IPFS, signing or submitting transactions. The fixture exercises one local factory. It does not test staging history, live Base, route registration, production network isolation or the socket mounts below. The [consumer settings](../../backend/src/indexing/settings.ts), [reader settings](../../packages/indexer/reader/settings.ts), [Ponder settings](../../packages/indexer/settings.ts) and [fork policy](../../backend/src/indexing/fork-policy.ts) define the candidate boundaries.

## Database lifecycle

`npm run build:migrator` packages the one-shot command and its SQL in `backend/dist`. The isolated `migrator` target of `docker/indexer.Dockerfile` runs the same bundle. Pass exactly one operation as an argument. Supply each operation its own protected environment. Keep these credentials out of the running web, API and wallet processes.

| Command | Required settings | Effect |
| --- | --- | --- |
| `bootstrap` | `POSTGRES_URL` for the administrator and distinct 32-byte lowercase hex values for `PONDER_PASSWORD`, `MIGRATOR_PASSWORD`, `FUSION_PASSWORD` and `READER_PASSWORD` | Creates roles and schema ownership in a fresh database in one transaction. Existing roles cause a failure. Never run during restart or upgrade. |
| `migrate` | `MIGRATOR_DATABASE_URL` | Applies pending numbered migrations under a lock before workers start. |
| `publish` | `MIGRATOR_DATABASE_URL`, `PONDER_DATABASE_URL` for the same database, `PONDER_SQL_URL`, `DATABASE_SCHEMA`, `CHAIN_SCOPE_ID` and `INDEX_GENERATION_ID` | Reads the local head through private HTTP and checks its height and hash in the transaction that switches views. Missing or mismatched coverage leaves the previous publication in place. |

Use a separate physical schema for each rebuild. Keep the previous schema and matching fork checkpoint available through verification. If the candidate is still indexing, wait for a committed local head and rerun only `publish`. A health response alone cannot authorize the switch.

### Publication and metadata recovery

The publication command allows two minutes for the local head after Ponder
becomes healthy. It reports progress every ten seconds. An empty result
(`LOCAL_HEAD_UNAVAILABLE`), unhealthy HTTP endpoint (`PONDER_NOT_READY`),
timeout or failed read can be polled again. An invalid, duplicate or wrongly
scoped row stops publication. The database still checks the selected hash
against the checkpoint in the same transaction as the view changes. A failed
transaction is never retried by this wait loop.

The consumer schedules a single metadata worker after a durable cursor update.
The worker uses the existing pool, an independent retry timer and its own lease
deadlines. Cursor updates continue when an enrichment query is blocked.
Readiness still requires the verified node, index and consumer to agree.

Migration 016 requeues exhausted version-one metadata jobs once, only for
the current epoch and a matching published creation event and checkpoint
inside the consumed prefix. Missing metadata and cancelled jobs stay untouched.
The worker starts its lookup with the leased event by setting
`join_collapse_limit` locally to the transaction. No database role override is
required. Compare completed jobs and canonical enrichment rows independently
of the on-chain receipt count.

## Independent chain reader

Run the bundled worker with `node backend/dist/reader.mjs` in the isolated reader environment below. Supply `CHAIN_READER_MANIFEST` as strict JSON containing `profile`, the 64-hex public `runtimeGeneration`, ordered [local sources](../../packages/indexer/src/sources.ts), `multicallCodeHash` and `settlementCodeHash`. Use the field name `sources` for that array. Profiles `demo`, `dev` and `stage` require a `pin` with `blockNumber`, `blockHash` and `instance`, route policy 1 or 2 on the active indexed deployment and Base USDC. The isolated `fixture` requires `instanceId` and a non-forked Anvil. The [worker](../../packages/indexer/reader/runtime.ts) checks chain 31337, instance, pin, deployment receipts, bindings and bytecode independently of Ponder. It rechecks canonical hashes before accepting samples.

See the [policy 2 rollout](INDEXER-CUTOVER.md#native-eth-route-policy) for the new deployment, migrations 007–011 and verification of earlier vaults.

Migration 003 expires the old head leases. The reader checks the head every five seconds and issues a 30-second lease scoped to the manifest, runtime and index generation. At each new head it samples listed stocks. While the hash stays unchanged it retries missing entries and reuses successful reads. [Vault valuations](SOURCE-REFRESH.md#active-refresh-policy) run on their own schedule in pages of up to 128 known vaults.

Optional failures stay explicit. Raw rows in `chain_ops.asset_observation` can lead the index. Fusion reads `chain_ops.canonical_observation` only with a fresh `chain_ops.active_head` and an exact indexed block number, hash and timestamp. Lost head ancestry invalidates that generation's evidence.

The [reader integration test](../../tests/integration/indexer-reader.test.mts) runs without a wallet listener. It compares pinned Multicall3 values with direct reads, measures cold and repeated aggregate counts and exercises delayed index publication. It does not measure live upstream fork cache costs.

## Bounded Base history

Ponder accepts `CLANKER_INDEX_ENABLED=1` with a private `PONDER_BASE_RPC_URL`, a verified local fork pin and `CLANKER_BACKFILL_HOURS` from 1 to 168. One hour is the default. Setting `CLANKER_INDEX_ENABLED=0` disables the Base stream. The archive verifies chain 8453 and the pinned hash. It locates the first timestamp strictly after the cutoff, intersects the interval with each factory lifetime and closes at the pin. Local execution continues on 31337. Keep the pin, hours, schema and generation together for a restart.

The [launch fixture](../../tests/integration/indexer-launches.test.mts) uses a loopback 8453 provider and ten-block log ranges. A measured 18,000-block cold run took about 72 seconds for both an empty hour and 107 synthetic launches. The two runs made 1,807 and 1,814 log requests. A restart and a fresh generation with intact cache took about four and five seconds respectively with zero additional log requests. Local advancement did not restart the Base scan. These timings exclude the HTTPS provider budget and cannot predict shared account usage. Cross-checks at occupied and sampled blocks cannot detect every omission by an upstream provider.

Health exposes local execution, scheduling and Base coverage separately. The `routes` section reports indexed launches, resolved paths, pending checks and tradable rows when available. Treat missing coverage as unavailable. A launch can have a verified path and still lack current buy and sell checks.

## Fork service profiles

| Profile | API and wallet boundary | Verification |
| --- | --- | --- |
| Standalone `demo` profile | A service token authenticates loopback API requests. Wallet ingress is loopback only. | Verify the pin, local instance and deployment before exposing the wallet. This profile disables registration. |
| Root demo preset and split dev | Both use the `dev` profile. The frontend server uses a service token at `http://backend:3001` and reads the restricted wallet at `http://anvil:8546`. The browser sees `127.0.0.1:8546`. | The fork launcher owns the verifier. Policy 2 uses the [bounded registration queue](CLANKER-INDEX.md#local-registration). |
| Staging | The API has no public host. The frontend server calls it with the [release's service credential](LIGHTSAIL-DEPLOYMENT.md#service-credential). A separate wallet host serves the restricted listener. | Fusion refuses an expired credential or one from another release. Only staging accepts operator approval-removal evidence. The [bounded registration queue](CLANKER-INDEX.md#local-registration) requires a staging-specific operator budget. Keep the fork lifecycle manual. |
| Live Base | Disabled for these profiles. | Reject live execution, including a Base manifest mixed with local fork evidence. |

## Process boundaries

Give each child its own explicit environment. Both the consumer and reader accept `CHAIN_SCOPE_ID`, `INDEX_GENERATION_ID` and `DATABASE_URL` with a dedicated password at `postgres:5432` or loopback. The only optional process metadata is `PATH`, `HOME`, `HOSTNAME`, `NODE_ENV`, `NODE_VERSION` and `YARN_VERSION`. Exclude root environment files, PG overrides, RPC aliases, signing material and legacy registration switches. Never log connection strings or SQL query parameters.

| Process | Access |
| --- | --- |
| Fusion consumer | Login `fusion` writes its application tables and reads selected views. `PONDER_SQL_URL` is `http://ponder:42069/sql` or the isolated fixture's loopback HTTP port ending in `/sql`. Allow SQL, SSE and `/ready` on that origin. Deny node, wallet and public RPC egress, including host routes. Give Fusion its own network namespace. |
| Ponder | Login `ponder` owns physical history. The fixture uses `PONDER_LOCAL_RPC_URL`, an independently checked 31337 factory anchor and a private SQL listener. Only the bounded Base source receives an archive credential. |
| Reader | Login `chain_reader` writes designated `chain_ops` records only. Require `EXPECTED_CHAIN_ID=31337`, `CHAIN_READER_RPC_URL=http://127.0.0.1:8545` and `FUSION_VALUATION_INTERVAL_MS` from 15000 to 120000. Read-only RPC methods, no listener, signer, operation socket or arbitrary calls. Outside fixtures the reader also fetches [Trending](CLANKER-INDEX.md#trending-discovery) over HTTPS from `www.clanker.world`. Loss of this feed leaves on-chain route checks available. |
| Migration tool | Short-lived `migrator` login for app schemas and publication. No service inherits it. |
| Fork launcher | No database access. Keep provider secrets, verifier signer and staging evidence here. Keep the internal queue on 8545 and raw Anvil on 18567 private. Only trusted chain clients may reach the queue. |

The integrated frontend calls Fusion directly on the private network. Fusion on 3001 authenticates the dev token or the staging release's credential. Route only the wallet host to the launcher's 8546 listener. Accept allowlisted reads and single signed 31337 submissions. Check origin, pin, instance, generation and deployment before queueing and again before sending. Keep wallet access closed on failed runtime checks while the private queue, reader and indexer start independently.

## Direct HTTP boundary

The isolated [Fusion entry](../../backend/src/http/fusion.ts) accepts validated [HTTP settings](../../backend/src/config/fusion.ts) and injected indexed handlers. The direct listener authenticates before accepting uploads, uses the local token in demo and dev and requires the active release's credential in staging. It has no service RPC route. Identity publication and explicit registration require the configured public app origin. Registration requires a fresh capability for the active indexed deployment in dev or staging. Only staging can request approval evidence. Neither operation is available without its handler.

Run `npm run test:split` to exercise the [direct HTTP fixture](../../tests/integration/split-api.test.mts) with loopback TCP, temporary Unix mounts and local test keys. The fixture checks the bundled imports and exercises status reads with the launcher clients. It uses injected data and operations, without a live fork, external identity provider or Compose mounts.

## Private Unix sockets

Use separate per-environment directories under `/run/fusion/<profile>/`. Each listener runs as a dedicated non-root owner. Use directory mode 0750, socket mode 0660 and a distinct group per caller. Reapply ownership and modes on restart. Only the listener mounts its directory writable. Client mounts are read-only. Exclude Caddy, frontend, reader and Ponder from all four mounts. Never mount the Docker socket, node files or keys with them.

| Socket | Listener | Sole client and allowed operations |
| --- | --- | --- |
| `health/api.sock` | Fusion | Container-local health probe, no shared mount. GET `/api/v1/health` only. |
| `runtime/api.sock` | Fusion | Fork launcher. GET `/api/v1/runtime` only. |
| `deployment/api.sock` | Fusion | Host deployment account. GET either status path. Run chain checks in the fork namespace. |
| `operations/fork.sock` | Launcher | Fusion only. Verifier readiness, explicit route registration and staging-only approval proof. |

Select the caller by listener. Reject all other methods, paths and queries. No public fallback or bearer credential unlocks these sockets. Missing mounts or incorrect permissions close the affected capability only.

## Restricted fork operations

The API obtains current verifier readiness on the operations socket. The launcher independently verifies 31337, the pin, instance, manifest, factory, local executor implementation, manifest policy and configured verifier signer at the current head. Fusion compares the binding against its expected deployment. The reader has no launcher access. Its contract is a narrow read-only view of Fusion's latest successful observation containing only the fork binding, verifier, observation time and expiry. The view is separate from the reader's independent `chain_ops.active_head`. It carries no credential, command or registration intent. The [route migration](../../packages/indexer/db/004-routes.sql) defines the jobs and verifier observations. The launcher owns the operations listener.

Withdraw the observation on signer or socket failure. Invalidate on expiry, a new head or a changed binding. Check freshness again when serving a previously visible choice. A matching row permits only a read-only registration simulation from the verifier address. Hide candidates needing registration on failure. Existing canonical registrations still require current route checks.

The policy 2 worker requires a local operator batch and an eligible ranked or explicitly approved candidate. Policy 1 retains the authenticated legacy operation. Send a typed operation with the token and bound canonical launch, deployment, path and digest evidence. Reject arbitrary URLs, methods, accounts, destinations, calldata and caller-selected paths. Never authorize submission from a stored observation. The launcher repeats identity and current evidence checks, simulates pending state and serializes submissions per signer. Skip stocks and matching registrations. Require a verified receipt and matching digest. Reconcile uncertain submissions read-only without automatic resubmission. Approval proof accepts only a transaction hash on a matching staging fork and checks the operator record inside the launcher.

### Restart after an uncertain registration

On the local policy 2 fork, migration 015 records the verifier nonce and the exact evidence deadline when Fusion reserves a registration. A worker may stop before the launcher receives the request. The next worker can release that reservation only after the following checks pass.

- The original signing deadline has passed. The launcher rejects expired evidence before broadcasting.
- A later verifier lease matches the current fork and deployment. The launcher grants it after reconciling its journal and checking that pending and mined nonces agree.
- The nonce still matches the reservation and there is no indexed registration for the asset.

Releasing the reservation restores its batch slot. The worker checks the current ranking or operator request, budget, reviews and route again. A late response cannot update a newer reservation. A changed nonce, an unresolved journal or a reservation from before migration 015 requires matching indexed evidence or operator reconciliation. A confirmed submission stays blocked until fresh two-way checks pass.

The launcher creates `operations/unresolved-registration.json` in its own private volume with mode 0600 and flushes it before sending. Preserve this file when restoring the fork. It contains the transaction hash, executor, token, issuer and expected event fields only. Neither the signed bytes nor a command to replay them are stored.

After a restart the launcher checks the receipt, canonical block, executor digest and event before releasing the signer. A missing or conflicting receipt leaves the signer unavailable. An unreadable or truncated record also blocks new registrations. Preserve the record for investigation and reconcile it against the matching fork backup. Never discard it merely to reopen the signer. A confirmed success or a proven revert closes the record.

The [operations fixture](../../tests/integration/indexer-operations.test.mts) disconnects the sender, restarts the operations listener, substitutes an orphaned receipt and restores the canonical receipt. The test asserts exactly one network submission and verifies that a malformed record blocks readiness.

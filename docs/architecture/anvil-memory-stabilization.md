# Resilient staging fork — implementation plan

Status: explicitly requested planning artifact for review. No runtime change is
authorized by this document. Replace it with architecture notes
(FORK-RUNTIME.md, LIGHTSAIL-DEPLOYMENT.md) once the work lands.

## Goal

The staging fork is always available on the existing Lightsail host
(`fusion-staging-tokyo`, 2 vCPU, 4 GB, ap-northeast-1):
`https://rpc-stg.jitterlabs.xyz` answers chain 31337 on the pinned fork and
`https://api-stg.jitterlabs.xyz` serves the backend.

| Objective | Target (proposed) |
|---|---|
| Availability of both hostnames | 99.5% per 30 days (≤ 3.6 h downtime) |
| Recovery after an Anvil crash or kill (RTO) | ≤ 5 min, without an operator |
| Chain state lost by a non-graceful stop (RPO) | ≤ 5 min of local blocks |
| Recovery after host loss | ≤ 2 h, from runbook, to the last checkpoint ≤ 24 h old |
| Detection of an outage | ≤ 15 min, alert to the team |

No instance upgrade: the evidence shows a software fault, not undersizing.

## What failed on 2026-12-23

1. **Leak:** Anvil keeps every upstream block and receipt it fetches in memory.
   The Clanker history worker scanned pre-pin history through it; Anvil reached
   3.2 GiB and the kernel's global OOM killer stopped it at 02:41 UTC.
   Measured with the same binary: ~100–280 KiB retained per historical block
   for `eth_getBlockByNumber` and `eth_getBlockReceipts`; `eth_call` flat. The
   local chain advanced one block, so local history is not the cause.
2. **Cascade:** backend, gateway and Caddy join Anvil's network namespace
   (`network_mode: service:anvil`). Docker restarted Anvil, but the others kept
   the dead namespace: ports 80/443 refused, the backend lost Anvil. One kill
   became a full outage.
3. **No detection:** the outage was found hours later by hand.
4. **Data at risk:** a non-graceful stop loses up to one hour of local blocks
   (hourly `--state-interval`) and the whole upstream cache (written only on a
   graceful exit).

## Failure modes and defences

| Failure | Prevent | Contain / recover automatically | Detect |
|---|---|---|---|
| Memory growth from upstream history | Route pre-pin historical reads around Anvil (proxy) | Container memory limit + host swap; supervisor restarts gracefully before the limit | RSS sampled every minute; warning 512 MiB, critical 1 GiB |
| Anvil crash, OOM or kill | — | Docker restarts Anvil; dependents keep a stable namespace (holder) | Supervisor journal event; external probe |
| Anvil alive but unresponsive | — | Supervisor: 3 failed RPC probes → graceful restart (state dump first) | Supervisor; external probe |
| Dependent crash (backend, gateway, Caddy) | — | Docker restart policy, unaffected by Anvil | Health checks; external probe |
| Archive upstream throttling or outage | Shared CU budget; warm persistent cache | Proxy maps 429 to 429, indexer backs off; pinned reads served from cache | Proxy error counters in the journal |
| Corrupt or truncated state file | Rotated, checksummed checkpoints | Supervisor restores the newest valid checkpoint | Checksum failure logged |
| Disk filling | Checkpoint and backup pruning | Disk check before dumps and restarts | Free-space sample; warning below 20% |
| Host reboot | `restart: unless-stopped`, holder first | Stack comes up in order | External probe |
| Host loss | Daily off-host checkpoint, Lightsail snapshots | Runbook: Terraform host, restore checkpoint and cache | External probe |
| Release or restart workflow fault | Existing lock, lease, preflight and recovery | Existing recovery phases | Workflow failure |

## Architecture changes

### 1. Stable namespace holder

Introduce a minimal, never-restarted `netns` service (pinned `pause` image,
no process work) that owns the network namespace and publishes 80/443. Anvil,
backend, gateway and Caddy all join `service:netns` instead of `service:anvil`.

- An Anvil restart, crash or OOM then leaves every other container attached
  and reachable on 127.0.0.1; only Anvil's own port is briefly closed.
- Ports stay on 127.0.0.1 inside the namespace, so the existing security model
  (only Caddy listens publicly) is unchanged.
- Release and restart topology checks (`staging-policy.mts`,
  `staging-anvil-policy.mts`) change from "joined to Anvil" to "joined to the
  holder"; the holder must be running, pinned and never recreated by releases.
- Migration needs one supervised restart through the restart workflow
  (reason `config`), which already backs up state and cache.

This removes the cascade structurally, so no watcher has to repair namespaces.

### 2. Stop the leak in the Anvil-side proxy

Route reads pinned to blocks at or before the fork pin to the archive in
`scripts/demo/local-rpc.cts`, keeping the archive URL inside the Anvil
container (the backend may not hold it; `fork-startup.test.mts` enforces this).
PR #7 started this. Before it ships:

- Route heights **≤ pin** (the pin block is identical upstream), including
  `eth_getLogs` ranges ending at the pin, which the worker always produces.
- Hash lookups (`eth_getTransactionReceipt`, `eth_getTransactionByHash`,
  `eth_getBlockByHash`): archive first, used only when its block number is
  ≤ pin, otherwise Anvil.
- Forward the historical part of a batch as one batch, not call by call.
- Preserve the indexer's error semantics: map archive errors to sanitized
  messages it classifies (range limit, throttled, timeout); pass 429 through.
  A generic error turns `RANGE_LIMIT` into `RPC_FAILURE` and stalls the scan.
- Check chain 8453 and the pin hash on the archive at startup; refuse to route
  on mismatch with a stable code.
- No fallback to Anvil for pre-pin reads on archive failure.
- Shared Alchemy budget (Free plan 300 CU/s): Anvil 200, proxy 100 through a
  token bucket; policy check that the sum is ≤ 300.

### 3. Fork supervisor on the host

A systemd service (`fusion-fork-supervisor`) installed and verified by the
restart workflow. It works only through Compose and the existing lock:

- Every 30 s: `eth_chainId` and `eth_blockNumber` through 127.0.0.1:8545 with a
  10 s timeout; Anvil RSS from its cgroup; free disk.
- 3 consecutive probe failures, or RSS above 85% of the memory limit:
  take `/opt/base-stock/deployment.lock`, skip while `deployment.active` exists,
  then `docker compose stop -t 120 anvil && up -d --wait anvil` (graceful, so
  state and cache flush), verify chain, pin and head ≥ previous, release the
  lock. At most 3 restarts per hour, then stop acting and raise
  `FORK_SUPERVISOR_GAVE_UP`.
- Logs stable codes to the journal: `ANVIL_MEMORY_WARNING`,
  `ANVIL_MEMORY_CRITICAL`, `ANVIL_UNRESPONSIVE`, `ANVIL_RESTARTED`,
  `CHECKPOINT_*`, `DISK_LOW`.

### 4. Bounded resources

Only after the leak fix ships, so a limit is a safety net, not a crash loop:

- `anvil`: `mem_limit: 2g`, `mem_reservation: 1536m`, `memswap_limit: 3g`.
- Host: 2 GiB swapfile (disk is 9% used), `vm.swappiness=10`.
- `bootstrap` and `populate` jobs: `mem_limit: 768m`, so a demo batch cannot
  starve Anvil.
- Backend, gateway, Caddy: limits from measured peaks plus 50%.

### 5. Checkpoints, cache and backups

- `ANVIL_STATE_INTERVAL_SECONDS` 3600 → 300 (RPO ≤ 5 min), after measuring
  dump time and peak memory on the current 139 MB state; keep 3600 if a dump
  pauses the RPC for more than 2 s.
- After each dump the supervisor copies `state.json` to
  `/opt/base-stock/checkpoints/` with a SHA-256 and the head block; keep 12
  five-minute and 24 hourly copies. On a start whose state fails to load, the
  supervisor restores the newest valid copy.
- Upstream cache: written only on a graceful exit. Graceful supervisor
  restarts keep it warm; no scheduled restarts are added for this.
- Off-host: daily encrypted upload of the newest checkpoint, cache and
  `anvil.env` checksum (not the key) to `fusion-tfstate-982030430321`'s
  sibling bucket `fusion-staging-backups-982030430321`, 14-day lifecycle.
  Lightsail automatic daily snapshots enabled through Terraform.

### 6. Detection outside the host

- A scheduled GitHub workflow every 10 minutes probes `rpc-stg` (chain ID and
  head) and `api-stg` (health) over HTTPS. Two consecutive failures open or
  update a single "Staging down" issue; recovery closes it. No new monitoring
  stack.
- SSM (registered 2026-12-23 as `mi-04069bdf83db5ef0c`) gives operators and
  workflows a shell without opening SSH; diagnostics use Run Command.

## Verification

Each item is a test or a drill with a recorded result.

| Check | Where | Pass |
|---|---|---|
| Routing table, batches, hash lookups, error mapping, 429, budget | Unit (proxy) | All rules covered |
| No pre-pin read reaches Anvil | Integration, fake archive and fake Anvil | Zero Anvil calls ≤ pin |
| Indexer memory | Manual, real archive, 500 blocks | Anvil RSS +< 50 MiB |
| Holder topology, limits, jobs | `test:fork-startup`, policy tests | Renders and passes policy |
| Supervisor decisions (probe, RSS, rate limit, lease, lock) | Unit, fake host | All branches |
| Drill: `kill -9` Anvil | Staging | Other containers stay up; RPC back ≤ 5 min; head ≥ last checkpoint |
| Drill: Anvil over its memory limit | Staging (memory hog via a test-only RPC load) | Graceful supervisor restart before the cgroup kill |
| Drill: `docker restart` of each dependent | Staging | Anvil untouched; service back ≤ 1 min |
| Drill: host reboot | Staging | Stack up in order; probe green ≤ 5 min |
| Drill: restore from checkpoint and from off-host backup | Staging | Contracts, balances and index cursors match |
| External probe | Staging | Issue opened ≤ 15 min after a forced outage, closed after recovery |
| Soak | Staging, 72 h with indexer and a demo batch | No OOM; RSS < 512 MiB; availability 100% |

## Delivery

| Step | Scope | Change to live staging |
|---|---|---|
| 0 | Restore now: recreate caddy, backend, gateway against the running Anvil | Recreate 3 containers; Anvil untouched |
| 1 | PR: proxy routing with the fixes in section 2 (supersedes PR #7's routing commit) | `version` restart through the workflow |
| 2 | PR: namespace holder, topology policies, migration | `config` restart through the workflow |
| 3 | PR: fork supervisor, limits, swap, job limits | Restart workflow installs and verifies |
| 4 | PR: checkpoints and rotation, off-host backups, Lightsail snapshots (Terraform) | Terraform plan reviewed before apply |
| 5 | PR: external probe workflow | None |
| 6 | Drills and 72 h soak; record results | Planned disruptions, announced |

Each PR carries its own tests and updates FORK-RUNTIME.md and
LIGHTSAIL-DEPLOYMENT.md. PR #7's `deployment-access` change goes into its own
PR together with the CI report fix (`report-model.mts` still lists it for PRs,
so every PR comment would read "25 of 26").

## Decisions needed

- Confirm the targets in "Goal".
- Alert channel for the external probe: GitHub issue (proposed) or another.
- Cost: Lightsail snapshots (~$0.05/GB-month) and a small S3 bucket.
- Whether a second archive provider is wanted as a fallback for the proxy
  (changes the cache partition question: `ANVIL_ORIGIN_ID`).

## Separate follow-ups

- Release populate failed with `BATCH_OUTCOME_UNREADABLE` on 2026-12-22.
- `state.json` grew from 21.8 MB to 139 MB after the restart; explain before
  tuning `--max-persisted-states`.

# Resilient staging fork — implementation plan

Status: explicitly requested planning artifact for review. No runtime change is
authorized by this document. Replace it with architecture notes
(FORK-RUNTIME.md, LIGHTSAIL-DEPLOYMENT.md) once the work lands.

## Goal

Staging Anvil never restarts on its own. It starts only when an operator runs
the manual restart workflow. If it stops for any other reason, it stays
stopped with its exit evidence intact, so the failure can be debugged.
Everything else is deployed around the running Anvil by normal releases. No
instance upgrade; the fault is in software, not capacity.

## What failed (2026-12-23)

| # | Problem | Cause |
|---|---|---|
| 1 | Anvil OOM-killed at 3.2 GiB | Anvil keeps every upstream block and receipt it fetches in memory (~100–280 KiB per historical block, measured). The backend's Clanker history worker scans pre-pin history through it. |
| 2 | Docker restarted Anvil automatically | `restart: unless-stopped` on the `anvil` service. |
| 3 | Full outage after that restart | Backend, gateway and Caddy join Anvil's network namespace and kept the dead one. |

## What can restart Anvil today

| # | Trigger | Automatic | Plan |
|---|---|---|---|
| 1 | Docker `restart: unless-stopped`, after a crash, OOM kill or host reboot | Yes | `restart: "no"` for Anvil (change 2) |
| 2 | Docker daemon restart by an automatic `docker.io` update (`live-restore=false`) | Yes | Enable `live-restore`, hold `docker.io` (change 3) |
| 3 | Out-of-memory kill | Yes (a stop) | Cause removed by the history proxy (change 1) |
| 4 | Manual restart workflow `staging-anvil.yml` | No | Kept as the only way to start Anvil (change 4) |

Releases (`staging-release.mts`) and the populate phase never touch Anvil;
`lightsail-release.test.mts` and `staging-populate.test.mts` assert it.

## Changes

### 1. History proxy beside Anvil

| # | Component | Where | Change |
|---|---|---|---|
| 1 | Anvil and its RPC proxy | Anvil container; Anvil `127.0.0.1:18567`, proxy `127.0.0.1:8545` | None |
| 2 | History proxy | New `history` container, joins Anvil's namespace, `127.0.0.1:8547` | New: answers pre-pin history from the archive, forwards everything else to `127.0.0.1:8545` |
| 3 | Backend | Backend container | `RPC_URL` → `http://127.0.0.1:8547` |
| 4 | Gateway, Caddy | Their containers | None; wallet traffic stays on `8545` |
| 5 | Archive | Alchemy Base mainnet | Reached by Anvil and the history proxy only |

The existing RPC proxy (`local-rpc.cts`) runs inside Anvil's container, so
changing it would need an Anvil restart. The new container is created by a
normal release (`up --no-deps`) next to the running Anvil.

Routing:

| # | Request | Route |
|---|---|---|
| 1 | `eth_getBlockByNumber`, `eth_getBlockReceipts` at height ≤ pin | Archive |
| 2 | `eth_getLogs` with numeric `fromBlock` and `toBlock` ≤ pin | Archive |
| 3 | `eth_getTransactionReceipt`, `eth_getTransactionByHash`, `eth_getBlockByHash` | Archive first; used only when the result is at or before the pin, otherwise `8545` |
| 4 | Everything else (tags, heights > pin, calls, submissions, `anvil_*`, chain ID) | `8545` |

Rules:

1. A batch whose historical calls go to the archive is forwarded as one batch.
2. Archive errors are mapped to messages the indexer classifies (range limit,
   throttled, timeout); a 429 stays a 429.
3. A pre-pin read never falls back to Anvil.
4. At startup the proxy checks the archive is Base (8453) with the pin's block
   hash; on mismatch it forwards everything to `8545` and logs a stable code.
5. The history proxy is limited to 100 CU/s by a token bucket. Anvil keeps
   300 CU/s until the next manual restart, which lowers it to 200
   (sum ≤ 300, checked by the stage policy).

### 2. No automatic Anvil restart

1. `deploy/compose.stage.yaml`: `anvil` gets `restart: "no"`. Backend,
   gateway and Caddy keep `unless-stopped`.
2. The running container gets the same policy with
   `docker update --restart=no <anvil>`, which does not stop it.
3. The manual restart workflow verifies the policy after it starts Anvil.
4. A repository test fails if the `anvil` service has any other restart
   policy, or if any workflow or script other than the manual restart stops,
   starts, restarts or recreates it.

After a crash or reboot, Anvil stays stopped. `docker inspect` keeps its exit
code, `OOMKilled` flag and finish time, and its logs stay readable.

### 3. Docker updates never restart containers

1. `"live-restore": true` in `/etc/docker/daemon.json`, applied with
   `systemctl reload docker`, which does not stop containers.
2. `apt-mark hold docker.io`, so unattended upgrades skip it.

Applied once through SSM and recorded in `LIGHTSAIL-DEPLOYMENT.md`.

### 4. Manual restart starts a stopped Anvil

Today `staging-anvil-policy.mts` refuses to run unless Anvil is running and
healthy, and it reads the binary hash from the running container. After
change 2 the workflow is the recovery path, so:

1. Add reason `recover`: accepted only when Anvil is stopped; records its exit
   code, `OOMKilled` flag, finish time and last log lines in the run evidence
   before anything else.
2. Read the binary hash from the image when the container is stopped.
3. Keep the existing backup, verification and dependent recreation steps.

## Consequences

1. A crash or reboot means downtime until an operator runs the restart
   workflow with `recover`. The trade is intended: no state change happens
   without a person deciding on it.
2. Dependents keep `unless-stopped`; after a reboot they cannot start without
   Anvil's namespace. The restart workflow recreates them, as it does today.

## Tasks

| # | Task | Files | Done when |
|---|---|---|---|
| 1 | Fix the split CI setup: contracts dependencies in BE and FE jobs; `repo:check` ignores build outputs | `.github/workflows/validate.yml`, `scripts/maintenance/check-layout.cts` | PR #7 checks green |
| 2 | Host: `docker update --restart=no` on Anvil; `live-restore`; `docker.io` hold | Host via SSM | `docker inspect` shows `no`; `docker info` shows live-restore true; Anvil container ID and start time unchanged |
| 3 | History proxy: routing table and rules 1–5 | `scripts/demo/history-proxy.cts` (new), shared classification from `scripts/demo/local-rpc.cts` | Unit tests per row and rule pass |
| 4 | `history` service: same image, `network_mode: service:anvil`, `env_file` anvil.env, health check | `deploy/compose.yaml`, `deploy/compose.stage.yaml` | `test:fork-startup` renders it; archive URL only in Anvil and history |
| 5 | Backend points at the history proxy | `deploy/env/stage/backend.env.example`, host `backend.env` | Release preflight checks `RPC_URL` |
| 6 | Release creates or updates `history` with backend and gateway; topology checks accept it | `scripts/deploy/staging-policy.mts`, `scripts/deploy/staging-release.mts` | Release integration tests pass; Anvil and Caddy untouched |
| 7 | Integration test: fake archive and fake Anvil, indexer call shapes | `tests/unit/tooling/` | No pre-pin read reaches `8545` |
| 8 | `restart: "no"` for Anvil and the repository test (change 2) | `deploy/compose.stage.yaml`, `tests/ci/` | Test passes; fails when the policy or a script changes |
| 9 | Manual restart: reason `recover` for a stopped Anvil, policy check, CU 200 (change 4, rule 5) | `.github/workflows/staging-anvil.yml`, `scripts/deploy/staging-anvil.mts`, `scripts/deploy/staging-anvil-policy.mts`, `scripts/deploy/staging-anvil-env.mts`, their tests | Policy and integration tests cover stopped, OOM-killed and running Anvil |
| 10 | Restore staging and deploy: update host `backend.env`, run the master release, recreate Caddy | Host via SSM, release workflow | Both hostnames answer; backend healthy; Anvil start time unchanged |
| 11 | Observe 24 h of indexing | Host via SSM | Anvil RSS stays under 512 MiB |
| 12 | Replace this plan with architecture notes | `docs/architecture/FORK-RUNTIME.md`, `docs/architecture/LIGHTSAIL-DEPLOYMENT.md`, `docs/architecture/MANUAL-STAGING.md` | This file removed |

Order: 1 and 2 first; 3–9 in one PR; 10–11 after it merges; 12 with or after
it. PR #7's routing inside `local-rpc.cts` (wired in `runtime.cts`) is dropped,
because deploying it needs an Anvil restart.

## Separate follow-ups

1. Release populate failed with `BATCH_OUTCOME_UNREADABLE` on 2026-12-22.
2. `state.json` grew from 21.8 MB to 139 MB after the 2026-12-22 restart.

# Resilient staging fork — implementation plan

Status: explicitly requested planning artifact for review. No runtime change is
authorized by this document. Replace it with architecture notes
(FORK-RUNTIME.md, LIGHTSAIL-DEPLOYMENT.md) once the work lands.

## Goal

The running staging Anvil is never restarted. The repository contains no code
that stops, restarts or recreates it, and the host does not restart it either.
Everything else is deployed around it by normal releases. No instance upgrade;
the fault is in software, not capacity.

## What failed (2026-12-23)

| # | Problem | Cause |
|---|---|---|
| 1 | Anvil OOM-killed at 3.2 GiB | Anvil keeps every upstream block and receipt it fetches in memory (~100–280 KiB per historical block, measured). The backend's Clanker history worker scans pre-pin history through it. |
| 2 | Full outage after Docker restarted Anvil | Backend, gateway and Caddy join Anvil's network namespace and kept the dead one. |

## What can restart Anvil today

| # | Trigger | Kind | Plan |
|---|---|---|---|
| 1 | Out-of-memory kill | Fault | Removed by the history proxy (change 1) |
| 2 | Manual restart workflow `staging-anvil.yml` | Repository code | Deleted (change 2) |
| 3 | Docker daemon restart by an automatic `docker.io` update (`live-restore=false`) | Host | Enable `live-restore`, hold `docker.io` (change 3) |
| 4 | Host reboot | Host | No automatic reboot is configured; stays rare |
| 5 | Docker `restart: unless-stopped` | Compose config | Kept: it only acts after Anvil has already died or the host rebooted, and brings the fork back instead of leaving it down |

Releases (`staging-release.mts`) and the populate phase already never touch
Anvil; `lightsail-release.test.mts` and `staging-populate.test.mts` assert it.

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
5. The history proxy is limited to 100 CU/s by a token bucket. Anvil keeps its
   configured 300 CU/s, which cannot change without a restart; once history
   bypasses Anvil its upstream traffic is small, and a 429 is handled by
   rule 2.

### 2. Remove the Anvil restart code

| # | Remove | Kind |
|---|---|---|
| 1 | `.github/workflows/staging-anvil.yml` | Workflow |
| 2 | `scripts/deploy/staging-anvil.mts`, `staging-anvil-policy.mts`, `staging-anvil-env.mts` | Scripts |
| 3 | `tests/ci/staging-anvil.test.mts`, `tests/ci/staging-anvil-env.test.mts`, `tests/integration/staging-anvil.test.mts` | Tests |
| 4 | `staging-anvil.test.mts` in the release step of `.github/workflows/validate.yml` | Workflow reference |
| 5 | "Manual Anvil restart" and every pointer to it | `LIGHTSAIL-DEPLOYMENT.md`, `CI-CD.md`, `MANUAL-STAGING.md`, `FORK-RUNTIME.md` |

Kept, because they prevent restarts: the release and populate assertions
above, and the wallet proxy's rejection of `anvil_reset`.

Add one repository test that fails if any workflow or deploy script stops,
restarts, recreates or removes the `anvil` service or container.

### 3. Host: Docker updates never restart containers

1. Set `"live-restore": true` in `/etc/docker/daemon.json` and apply it with
   `systemctl reload docker`, which does not stop containers.
2. `apt-mark hold docker.io`, so unattended upgrades skip it.

Both are applied once through SSM and recorded in `LIGHTSAIL-DEPLOYMENT.md`.

## Consequences

1. Anvil's configuration is frozen: upstream URL and key, CU limit, Anvil
   version and flags stay as they are. The Alchemy key in `anvil.env` must stay
   valid; the history proxy may use a separately rotated key.
2. If Anvil dies anyway (host reboot, crash), Docker starts it again and the
   containers that share its namespace lose it. The recovery command recreates
   caddy, backend, gateway and history only; Anvil is not touched.
3. A replacement host is a new fork started by Terraform and the runbook, not a
   restart of this one.

## Tasks

| # | Task | Files | Done when |
|---|---|---|---|
| 1 | Fix the split CI setup: contracts dependencies in BE and FE jobs; `repo:check` ignores build outputs | `.github/workflows/validate.yml`, `scripts/maintenance/check-layout.cts` | PR #7 checks green |
| 2 | History proxy: routing table and rules 1–5 | `scripts/demo/history-proxy.cts` (new), shared classification from `scripts/demo/local-rpc.cts` | Unit tests per row and rule pass |
| 3 | `history` service: same image, `network_mode: service:anvil`, `env_file` anvil.env, health check | `deploy/compose.yaml`, `deploy/compose.stage.yaml` | `test:fork-startup` renders it; archive URL only in Anvil and history |
| 4 | Backend points at the history proxy | `deploy/env/stage/backend.env.example`, host `backend.env` | Release preflight checks `RPC_URL` |
| 5 | Release creates or updates `history` with backend and gateway; topology checks accept it | `scripts/deploy/staging-policy.mts`, `scripts/deploy/staging-release.mts` | Release integration tests pass; Anvil and Caddy untouched |
| 6 | Integration test: fake archive and fake Anvil, indexer call shapes | `tests/unit/tooling/` | No pre-pin read reaches `8545` |
| 7 | Remove the Anvil restart code (change 2) and add the no-restart repository test | Files in change 2, `tests/ci/` | No reference to the restart workflow remains; test passes |
| 8 | Recovery command for consequence 2 | `docs/architecture/LIGHTSAIL-DEPLOYMENT.md` | One documented command recreates caddy, backend, gateway and history |
| 9 | Host: `live-restore` and `docker.io` hold (change 3) | Host via SSM | `docker info` shows live-restore true; Anvil container ID and start time unchanged |
| 10 | Restore staging and deploy: update host `backend.env`, run the master release, recreate Caddy | Host via SSM, release workflow | Both hostnames answer; backend healthy; Anvil start time unchanged |
| 11 | Observe 24 h of indexing | Host via SSM | Anvil RSS stays under 512 MiB |
| 12 | Replace this plan with architecture notes | `docs/architecture/FORK-RUNTIME.md`, `docs/architecture/LIGHTSAIL-DEPLOYMENT.md` | This file removed |

Order: 1 and 9 first; 2–8 in one PR; 10–11 after it merges; 12 with or after
it. PR #7's routing inside `local-rpc.cts` (wired in `runtime.cts`) is dropped,
because deploying it needs an Anvil restart.

## Separate follow-ups

1. Release populate failed with `BATCH_OUTCOME_UNREADABLE` on 2026-12-22.
2. `state.json` grew from 21.8 MB to 139 MB after the 2026-12-22 restart.

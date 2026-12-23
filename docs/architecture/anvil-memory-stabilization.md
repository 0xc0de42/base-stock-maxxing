# Resilient staging fork — implementation plan

Status: explicitly requested planning artifact for review. No runtime change is
authorized by this document. Replace it with architecture notes
(FORK-RUNTIME.md, LIGHTSAIL-DEPLOYMENT.md) once the work lands.

## Goal

Staging Anvil stops growing and never restarts on its own. It starts only when
an operator runs the manual restart workflow. If it stops for any other reason,
it stays stopped with its exit evidence intact, so the failure can be
debugged. No instance upgrade; the fault is in software, not capacity.

## What failed (2026-12-23)

| # | Problem | Cause |
|---|---|---|
| 1 | Anvil OOM-killed at 3.2 GiB | Anvil keeps every upstream block and receipt it fetches in memory (~100–280 KiB per historical block, measured). The backend's Clanker history worker scans pre-pin history through it. |
| 2 | Docker restarted Anvil automatically | `restart: unless-stopped` on the `anvil` service. |
| 3 | Full outage after that restart | Backend, gateway and Caddy join Anvil's network namespace and kept the dead one. |

## What can restart Anvil today

| # | Trigger | Automatic | Plan |
|---|---|---|---|
| 1 | Docker `restart: unless-stopped`, after a crash, OOM kill or host reboot | Yes | `restart: "no"` for Anvil (change 3) |
| 2 | Docker daemon restart by an automatic `docker.io` update (`live-restore=false`) | Yes | Enable `live-restore`, hold `docker.io` (change 4) |
| 3 | Out-of-memory kill | Yes (a stop) | Cause removed by routing (change 1); damage confined by a memory limit (change 3) |
| 4 | Manual restart workflow `staging-anvil.yml` | No | Kept as the only way to start Anvil (change 5) |

Releases (`staging-release.mts`) and the populate phase never touch Anvil;
`lightsail-release.test.mts` and `staging-populate.test.mts` assert it.

## Changes

### 1. Route pre-pin history in Anvil's RPC proxy

The RPC proxy `scripts/demo/local-rpc.cts` runs in the Anvil container on
`127.0.0.1:8545` and forwards to Anvil on `127.0.0.1:18567`. Backend and
gateway already call it. It sends reads at or before the fork pin straight to
the archive, so Anvil never fetches or keeps them. The archive URL stays in the
Anvil container, as `fork-startup.test.mts` requires.

PR #7 implements the routing (`472a248`). It ships with these corrections:

| # | Request | Route |
|---|---|---|
| 1 | `eth_getBlockByNumber`, `eth_getBlockReceipts`, `eth_getBlockTransactionCountByNumber`, `eth_getTransactionByBlockNumberAndIndex` at height ≤ pin (PR #7: `<`) | Archive |
| 2 | `eth_getLogs` with numeric `fromBlock` and `toBlock` ≤ pin (PR #7: `<`) | Archive |
| 3 | `eth_getTransactionReceipt`, `eth_getTransactionByHash`, `eth_getBlockByHash` (PR #7: not routed) | Archive first; used only when the result is at or before the pin, otherwise Anvil |
| 4 | Everything else (tags, heights > pin, calls, submissions, `anvil_*`, chain ID) | Anvil |

Rules:

1. A batch whose historical calls go to the archive is forwarded as one batch
   (PR #7: one call at a time).
2. Archive errors are mapped to messages the indexer classifies (range limit,
   throttled, timeout); a 429 stays a 429. PR #7 masks every archive error as
   `-32000` and turns a 429 into a 502, so the indexer retries the same range
   forever instead of splitting or backing off.
3. A pre-pin read never falls back to Anvil.
4. At startup the proxy checks the archive is Base (8453) with the pin's block
   hash; on mismatch it does not route and logs a stable code.
5. One Alchemy allowance (300 CU/s): Anvil 200 through
   `ANVIL_COMPUTE_UNITS_PER_SECOND`, the proxy 100 through a token bucket and
   `ARCHIVE_COMPUTE_UNITS_PER_SECOND`; the stage policy rejects a sum above 300.

### 2. One manual restart deploys it

The proxy runs inside the Anvil container, so the new code reaches staging
through one run of the manual restart workflow. That run also applies changes
3 and 5, and recreates backend, gateway and Caddy, which restores staging.
Later routing changes need another manual restart.

### 3. No automatic restart; failure confined to Anvil

1. `deploy/compose.stage.yaml`: `anvil` gets `restart: "no"` and
   `mem_limit: 2g`. Backend, gateway and Caddy keep `unless-stopped`.
2. Until the restart, the running container gets the policy in place with
   `docker update --restart=no <anvil>`, which does not stop it.
3. A repository test fails if the `anvil` service has another restart policy,
   or if any workflow or script other than the manual restart stops, starts,
   restarts or recreates it.

After a crash, a memory-limit kill or a reboot, Anvil stays stopped;
`docker inspect` keeps its exit code, `OOMKilled` flag and finish time.

### 4. Docker updates never restart containers

1. `"live-restore": true` in `/etc/docker/daemon.json`, applied with
   `systemctl reload docker`, which does not stop containers.
2. `apt-mark hold docker.io`, so unattended upgrades skip it.

### 5. Manual restart starts a stopped Anvil

`staging-anvil-policy.mts` refuses to run unless Anvil is running and healthy,
and reads the binary hash from the running container. So:

1. Add reason `recover`: accepted only when Anvil is stopped; records its exit
   code, `OOMKilled` flag, finish time and last log lines before anything else.
2. Read the binary hash from the image when the container is stopped.
3. After starting Anvil, verify its restart policy is `no` and its memory
   limit is set.

## Tasks

| # | Task | Files | Done when |
|---|---|---|---|
| 1 | Fix the split CI setup: contracts dependencies in BE and FE jobs; `repo:check` ignores build outputs | `.github/workflows/validate.yml`, `scripts/maintenance/check-layout.cts` | PR #7 checks green |
| 2 | Host: `docker update --restart=no` on Anvil; `live-restore`; `docker.io` hold | Host via SSM | `docker inspect` shows `no`; `docker info` shows live-restore true; Anvil container ID and start time unchanged |
| 3 | Routing corrections: rows 1–3, rules 1–4 | `scripts/demo/local-rpc.cts`, `scripts/demo/runtime.cts`, `tests/unit/tooling/local-rpc-history-baseline.test.cts` | A unit test per row and rule |
| 4 | Shared CU budget (rule 5) | `scripts/demo/local-rpc.cts`, `scripts/demo/anvil-settings.cts`, `scripts/deploy/staging-anvil-env.mts`, `deploy/env/stage/anvil.env.example` | Budget and policy tests pass |
| 5 | Integration test: fake archive and fake Anvil, indexer call shapes | `tests/unit/tooling/` | No pre-pin read reaches Anvil |
| 6 | `restart: "no"`, `mem_limit: 2g`, and the repository test (change 3) | `deploy/compose.stage.yaml`, `tests/ci/` | Test passes; fails when the policy or a script changes |
| 7 | Manual restart: `recover`, binary hash from the image, policy and limit check (change 5); confirm which reason covers a new runtime image with the same Anvil binary | `scripts/deploy/staging-anvil.mts`, `scripts/deploy/staging-anvil-policy.mts`, `.github/workflows/staging-anvil.yml`, their tests | Tests cover stopped, OOM-killed and running Anvil |
| 8 | CI report: `deployment-access` is not a PR check | `scripts/ci/report-model.mts`, `tests/ci/report.test.mts` | A green PR reports all checks passed |
| 9 | Deploy: merge PR #7, then run the manual restart once | Restart workflow | Both hostnames answer; Anvil at the pin with policy `no` and limit 2g |
| 10 | Observe 24 h of indexing | Host via SSM | Anvil RSS stays under 512 MiB |
| 11 | Replace this plan with architecture notes | `docs/architecture/FORK-RUNTIME.md`, `docs/architecture/LIGHTSAIL-DEPLOYMENT.md`, `docs/architecture/MANUAL-STAGING.md` | This file removed |

Order: 2 now; 1 and 3–8 on PR #7; 9–10 after it merges; 11 with or after it.
Staging stays down until task 9, unless backend, gateway and Caddy are
recreated earlier against the running Anvil.

## Separate follow-ups

1. Release populate failed with `BATCH_OUTCOME_UNREADABLE` on 2026-12-22.
2. `state.json` grew from 21.8 MB to 139 MB after the 2026-12-22 restart.

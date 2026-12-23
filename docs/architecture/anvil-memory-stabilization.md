# Resilient staging fork — implementation plan

Status: explicitly requested planning artifact for review. No runtime change is
authorized by this document. Replace it with architecture notes
(FORK-RUNTIME.md, LIGHTSAIL-DEPLOYMENT.md) once the work lands.

## Goal

Staging Anvil stops growing and never restarts on its own; it starts only
when an operator runs the manual restart workflow. If it stops for any other
reason, it stays stopped with its exit evidence intact. Staging lists only
tokens launched from block 66,837,943 up to the fork pin; production keeps the
full history. No new services, no instance upgrade.

## What failed (2026-12-23)

| # | Problem | Cause |
|---|---|---|
| 1 | Anvil OOM-killed at 3.2 GiB | The backend's Clanker indexer backfills history toward block 19,598,626 through Anvil, and Anvil keeps every upstream block and receipt it fetches in memory (~100–280 KiB per block, measured). |
| 2 | Docker restarted Anvil automatically | `restart: unless-stopped` on the `anvil` service. |
| 3 | Full outage after that restart | Backend, gateway and Caddy join Anvil's network namespace and kept the dead one. |

## Current staging catalog (read 2026-12-23)

| # | Item | Value |
|---|---|---|
| 1 | File | `clanker.sqlite.<pin hash>` on the `catalog` volume (SQLite, survives restarts) |
| 2 | Launches | 14,095 |
| 3 | Coverage | One range, blocks 66,837,943 → 73,277,761 (the pin) |
| 4 | Remaining backfill today | 19,598,626 → 66,837,942 (~47 M blocks), all through Anvil |

## Changes

### 1. Catalog start block

The indexer's lower bound becomes a setting, `CATALOG_INDEX_FROM_BLOCK`:

1. Unset: the earliest Clanker deployment block (production behaviour, unchanged).
2. Set: an integer between the earliest deployment block and the fork pin;
   anything else is a startup error with a stable code.
3. Coverage, gaps, `complete`, checkpoints and range selection use this bound
   instead of the global earliest block; deployments that start after a range
   are still filtered as today.
4. Staging sets `66837943`. The existing database already covers it to the pin,
   so the indexer reports complete and makes no historical requests.

Deployed by a normal release (backend only); Anvil is untouched.

### 2. Remove the archive routing

PR #7's routing in `scripts/demo/local-rpc.cts` (`ArchiveRoute`,
`routeHistorical`, wired in `runtime.cts`) is removed: with change 1 nothing
needs it. It was never deployed (Anvil was not restarted since PR #7). The
characterization test from PR #7 stays only if it still describes real
behaviour.

### 3. No automatic Anvil restart

1. Done on the host: `docker update --restart=no` on the running Anvil,
   Docker `live-restore` on, `docker.io` held.
2. `deploy/compose.stage.yaml`: `anvil` gets `restart: "no"`. Backend, gateway
   and Caddy keep `unless-stopped`.
3. A repository test fails if the `anvil` service has another restart policy,
   or if any workflow or script other than the manual restart stops, starts,
   restarts or recreates it.

### 4. Manual restart starts a stopped Anvil

`staging-anvil-policy.mts` refuses to run unless Anvil and backend are running
and healthy. Add reason `recover`, accepted only when Anvil is stopped or the
dependents are detached from its namespace; it records Anvil's exit code,
`OOMKilled` flag, finish time and last log lines before anything else, and
reads the binary hash from the image when the container is stopped.

## Tasks

| # | Task | Done when |
|---|---|---|
| 1 | CI split fix | Done on master (PR #7) |
| 2 | Host: restart policy `no`, live-restore, `docker.io` hold | Done 2026-12-23; Anvil container and start time unchanged |
| 3 | Remove the archive routing (change 2) | Tooling and fork-startup tests pass; `local-rpc.cts` matches pre-PR #7 behaviour |
| 4 | Catalog start block (change 1): backend setting, validation, indexer, `backend.env.example` for stage | Tests for unset, set, invalid, complete coverage and no historical reads |
| 5 | Anvil `restart: "no"` and the repository guard test (change 3) | Test passes; fails when the policy or a script changes |
| 6 | Manual restart `recover` (change 4) | Policy and integration tests cover stopped, OOM-killed, detached and healthy cases |
| 7 | CI report: `deployment-access` is not a PR check (verify on master first) | A green PR reports all checks passed |
| 8 | Restore and deploy: recreate caddy, backend, gateway against the running Anvil; add the setting to host `backend.env`; run the master release | Both hostnames answer; catalog complete; Anvil start time unchanged |
| 9 | Observe 24 h | Anvil RSS flat; no historical requests in backend logs |
| 10 | Replace this plan with architecture notes | This file removed |

Order: 3–7 in one PR; 8–9 after it merges, with approval; 10 last.

## Later

1. Production: full history, possibly as a prebuilt SQLite index per pin.
2. Anvil memory limit and a namespace holder, only if a new cause appears.
3. Release populate failure `BATCH_OUTCOME_UNREADABLE` (2026-12-22).

# Resilient staging fork — implementation plan

Status: explicitly requested planning artifact for review. No runtime change is
authorized by this document. Replace it with architecture notes
(FORK-RUNTIME.md, LIGHTSAIL-DEPLOYMENT.md) once the work lands.

## Goal

Keep the staging fork running on the existing Lightsail host without
restarting Anvil: remove what makes it grow, and deploy every change through
normal releases. No instance upgrade; the fault is in software, not capacity.

## What failed (2026-12-23)

| # | Problem | Cause |
|---|---|---|
| 1 | Anvil OOM-killed at 3.2 GiB | Anvil keeps every upstream block and receipt it fetches in memory (~100–280 KiB per historical block, measured). The backend's Clanker history worker scans pre-pin history through it. |
| 2 | Full outage after Docker restarted Anvil | Backend, gateway and Caddy join Anvil's network namespace and kept the dead one. |

Removing cause 1 removes the reason Anvil restarted, so cause 2 is not
addressed structurally (see "Accepted risk").

## Design: a history proxy beside Anvil

| # | Component | Where | Change |
|---|---|---|---|
| 1 | Anvil and its RPC proxy | Anvil container; Anvil `127.0.0.1:18567`, proxy `127.0.0.1:8545` | None. Keeps running. |
| 2 | History proxy | New `history` container, joins Anvil's namespace, `127.0.0.1:8547` | New. Answers pre-pin history from the archive; forwards everything else to `127.0.0.1:8545`. |
| 3 | Backend | Backend container | `RPC_URL` → `http://127.0.0.1:8547`. |
| 4 | Gateway, Caddy | Their containers | None. Wallet traffic stays on `127.0.0.1:8545`. |
| 5 | Archive | Alchemy Base mainnet | Reached by Anvil and the history proxy only. |

Why a separate container: the existing RPC proxy (`scripts/demo/local-rpc.cts`)
runs inside the Anvil process tree, so changing it means restarting Anvil. A new
container that joins Anvil's existing namespace is created by a normal release
(`up --no-deps`) while Anvil keeps running.

### Routing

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
5. Throughput: the history proxy is limited to 100 CU/s by a token bucket.
   Anvil keeps its running limit of 300 CU/s; once history bypasses it, its
   upstream traffic is small. Lower Anvil to 200 only at a restart that happens
   for another reason.

## Tasks

| # | Task | Files | Done when |
|---|---|---|---|
| 1 | Fix the split CI setup: contracts dependencies in BE and FE jobs; `repo:check` ignores build outputs | `.github/workflows/validate.yml`, `scripts/maintenance/check-layout.cts` | PR #7 checks green |
| 2 | History proxy: routing table and rules 1–5, reusing the classification in `local-rpc.cts` | `scripts/demo/history-proxy.cts` (new), `scripts/demo/local-rpc.cts` | Unit tests per row and rule pass |
| 3 | `history` service: same image, `network_mode: service:anvil`, `env_file` anvil.env, health check | `deploy/compose.yaml`, `deploy/compose.stage.yaml` | `test:fork-startup` renders it; archive URL only in Anvil and history |
| 4 | Backend points at the history proxy | `deploy/env/stage/backend.env.example`, host `backend.env` | Release preflight checks `RPC_URL` |
| 5 | Release creates or updates `history` with backend and gateway; topology checks accept it; Anvil and Caddy untouched | `scripts/deploy/staging-policy.mts`, `scripts/deploy/staging-release.mts` | Policy and release integration tests pass |
| 6 | Integration test: fake archive and fake Anvil, indexer call shapes | `tests/unit/tooling/` | No pre-pin read reaches `8545` |
| 7 | Restore staging and deploy: update host `backend.env`, run the master release (recreates backend, gateway, creates history), recreate Caddy | Host via SSM, release workflow | Both hostnames answer; backend healthy; Anvil not restarted |
| 8 | Observe 24 h of indexing | Host via SSM | Anvil RSS stays under 512 MiB |
| 9 | Recovery command for the accepted risk, documented and tested on a copy | `docs/architecture/LIGHTSAIL-DEPLOYMENT.md` | One command recreates caddy, backend, gateway and history |
| 10 | Replace this plan with architecture notes | `docs/architecture/FORK-RUNTIME.md`, `docs/architecture/LIGHTSAIL-DEPLOYMENT.md` | This file removed |

Order: 1; 2–6 in one PR; 7–8 after it merges; 9–10 with or after it. PR #7's
routing inside `local-rpc.cts` (wired in `runtime.cts`) is dropped, because
deploying it needs an Anvil restart.

## Accepted risk

If Anvil restarts anyway (host reboot, crash), the containers that share its
namespace lose it. Recovery is task 9's single command, run through SSM. A
namespace holder container would remove this risk, but introducing it requires
an Anvil restart, so it is deferred.

## Later, if needed

1. Namespace holder, at the next restart that happens for another reason.
2. Anvil memory limit, at the same restart.
3. Host supervisor, checkpoint rotation, off-host backups, external probe.

Separate follow-ups:

1. Release populate failed with `BATCH_OUTCOME_UNREADABLE` on 2026-12-22.
2. `state.json` grew from 21.8 MB to 139 MB after the 2026-12-22 restart.

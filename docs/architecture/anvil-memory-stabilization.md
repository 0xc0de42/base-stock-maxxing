# Resilient staging fork — implementation plan

Status: explicitly requested planning artifact for review. No runtime change is
authorized by this document. Replace it with architecture notes
(FORK-RUNTIME.md, LIGHTSAIL-DEPLOYMENT.md) once the work lands.

## Goal

Keep the staging fork available on the existing Lightsail host: `rpc-stg` and
`api-stg` should survive an Anvil crash or restart and recover without an
operator. No instance upgrade; the fault is in software, not capacity.

## What failed (2026-12-23)

| # | Problem | Cause |
|---|---|---|
| 1 | Anvil OOM-killed at 3.2 GiB | Anvil keeps every upstream block and receipt it fetches in memory (~100–280 KiB per historical block, measured). The Clanker history worker scans pre-pin history through it. |
| 2 | Full outage after Docker restarted Anvil | Backend, gateway and Caddy join Anvil's network namespace and kept the dead one. |

## Components

| # | Component | Where | Role |
|---|---|---|---|
| 1 | Anvil | Anvil container, `127.0.0.1:18567` | The fork. Fetches missing upstream data from the archive, limited by `--compute-units-per-second`. |
| 2 | RPC proxy | `scripts/demo/local-rpc.cts`, same container, `127.0.0.1:8545` | Front door for backend and gateway. Today it only serializes requests to Anvil; this plan teaches it to answer pre-pin history from the archive. |
| 3 | Archive | Alchemy Base mainnet, URL from `STAGING_BASE_FORK_UPSTREAM_RPC_URL` | Upstream history. The URL is only present in the Anvil container. |
| 4 | Backend, gateway, Caddy | Their own containers, sharing one network namespace | Clients of the proxy on 127.0.0.1. |

## Changes

### 1. Route pre-pin history around Anvil

The proxy sends reads pinned to blocks at or before the fork pin straight to
the archive, so Anvil never fetches or caches them. The archive URL stays
inside the Anvil container, as `fork-startup.test.mts` requires. PR #7 started
this.

| # | Request | Route |
|---|---|---|
| 1 | `eth_getBlockByNumber`, `eth_getBlockReceipts` at height ≤ pin | Archive |
| 2 | `eth_getLogs` with numeric `fromBlock` and `toBlock` ≤ pin | Archive |
| 3 | `eth_getTransactionReceipt`, `eth_getTransactionByHash`, `eth_getBlockByHash` | Archive first; used only when the result is at or before the pin, otherwise Anvil |
| 4 | Ranges spanning the pin, block tags (`latest`, `pending`, …), heights > pin | Anvil |
| 5 | Calls, submissions, `anvil_*`, `evm_*`, chain ID, anything else | Anvil |

Rules:

1. A batch whose historical calls go to the archive is forwarded as one batch,
   not call by call.
2. Archive errors are mapped to messages the indexer classifies (range limit,
   throttled, timeout); a 429 stays a 429. Range splitting and backoff keep
   working.
3. A pre-pin read never falls back to Anvil on archive failure.
4. On startup the proxy checks that the archive is Base (8453) and serves the
   pin's block hash; on mismatch it does not route and logs a stable code.
5. One Alchemy allowance (300 CU/s) is shared: Anvil 200 through
   `ANVIL_COMPUTE_UNITS_PER_SECOND`, the proxy 100 through a token bucket and a
   new `ARCHIVE_COMPUTE_UNITS_PER_SECOND`; the stage policy rejects a sum
   above 300.

### 2. Stable namespace holder

A minimal, never-restarted `netns` container (pinned `pause` image) owns the
network namespace and publishes 80/443. Anvil, backend, gateway and Caddy join
`service:netns` instead of `service:anvil`. When Docker restarts Anvil, the
others stay attached and reachable on 127.0.0.1; only Anvil's port is briefly
down.

### 3. Memory limit (after 1 ships)

`mem_limit: 2g` on Anvil. With 1 and 2 in place, a limit hit is a short Anvil
restart instead of a host OOM and an outage.

## Tasks

| # | Task | Files | Done when |
|---|---|---|---|
| 1 | Restore staging: recreate caddy, backend and gateway against the running Anvil; Anvil untouched | Host, via SSM | Both hostnames answer; backend healthy |
| 2 | Fix the split CI setup: contracts dependencies in BE and FE jobs; `repo:check` ignores build outputs | `.github/workflows/validate.yml`, `scripts/maintenance/check-layout.cts` | PR #7 checks green |
| 3 | Proxy routing table 1–5 and rules 1–4 | `scripts/demo/local-rpc.cts`, `scripts/demo/runtime.cts` | Unit tests per row and rule pass |
| 4 | Shared CU budget (rule 5) | `scripts/demo/local-rpc.cts`, `scripts/demo/anvil-settings.cts`, `scripts/deploy/staging-anvil-env.mts`, `deploy/env/stage/anvil.env.example` | Budget and policy tests pass |
| 5 | Routing integration test: fake archive and fake Anvil, indexer call shapes | `tests/unit/tooling/` | No pre-pin read reaches Anvil |
| 6 | Deploy routing: `version` restart through the restart workflow | Restart workflow | Anvil RSS stays under 512 MiB over 24 h of indexing |
| 7 | Namespace holder service; Anvil, backend, gateway, Caddy join it | `deploy/compose.yaml`, `deploy/compose.stage.yaml`, `deploy/compose.ingress.yaml` | `test:fork-startup` renders the topology |
| 8 | Topology policies accept only the holder layout; releases never recreate the holder | `scripts/deploy/staging-policy.mts`, `scripts/deploy/staging-anvil-policy.mts`, `scripts/deploy/staging-release.mts` | Policy and integration tests pass |
| 9 | Anvil memory limit | `deploy/compose.stage.yaml` | Compose config test passes |
| 10 | Deploy holder and limit: `config` restart through the restart workflow | Restart workflow | `kill -9` Anvil on staging: other containers stay up, RPC returns without an operator |
| 11 | Docs: replace this plan with architecture notes | `docs/architecture/FORK-RUNTIME.md`, `docs/architecture/LIGHTSAIL-DEPLOYMENT.md` | This file removed |

Order: 1 and 2 now; 3–6 in one PR; 7–10 in one PR; 11 with the last PR.

## Later, if needed

1. Host supervisor for a hung but running Anvil.
2. Shorter checkpoint interval and rotated checkpoints.
3. Off-host backups and Lightsail snapshots.
4. External uptime probe.

Separate follow-ups:

1. Release populate failed with `BATCH_OUTCOME_UNREADABLE` on 2026-12-22.
2. `state.json` grew from 21.8 MB to 139 MB after the 2026-12-22 restart.

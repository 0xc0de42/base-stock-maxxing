# Resilient staging fork — implementation plan

Status: explicitly requested planning artifact for review. No runtime change is
authorized by this document. Replace it with architecture notes
(FORK-RUNTIME.md, LIGHTSAIL-DEPLOYMENT.md) once the work lands.

## Goal

Keep the staging fork available on the existing Lightsail host: `rpc-stg` and
`api-stg` should survive an Anvil crash or restart and recover without an
operator. No instance upgrade; the fault is in software, not capacity.

## What failed (2026-12-23)

| Problem | Cause |
|---|---|
| Anvil OOM-killed at 3.2 GiB | Anvil keeps every upstream block and receipt it fetches in memory (~100–280 KiB per historical block, measured). The Clanker history worker scans pre-pin history through it. |
| Full outage after Docker restarted Anvil | Backend, gateway and Caddy join Anvil's network namespace and kept the dead one. |

## Changes

### 1. Route pre-pin history around Anvil

The Anvil-side proxy (`scripts/demo/local-rpc.cts`) sends reads pinned to
blocks at or before the fork pin straight to the archive. The archive URL stays
inside the Anvil container, as `fork-startup.test.mts` requires. PR #7 started
this; it ships with:

- heights ≤ pin, including `eth_getLogs` ranges that end at the pin;
- hash lookups (receipts, transactions, blocks): archive first, used only when
  the result is at or before the pin, otherwise Anvil;
- the historical part of a batch forwarded as one batch;
- archive errors mapped to messages the indexer classifies (range limit,
  throttled, timeout) and 429 passed through, so range splitting and backoff
  keep working;
- no fallback to Anvil for pre-pin reads;
- one Alchemy budget (300 CU/s): Anvil 200, proxy 100.

### 2. Stable namespace holder

A minimal, never-restarted `netns` container (pinned `pause` image) owns the
network namespace and publishes 80/443. Anvil, backend, gateway and Caddy join
`service:netns` instead of `service:anvil`. When Docker restarts Anvil, the
others stay attached and reachable on 127.0.0.1; only Anvil's port is briefly
down. Release and restart topology checks change from "joined to Anvil" to
"joined to the holder", and releases never recreate the holder.

### 3. Memory limit (after 1 ships)

`mem_limit: 2g` on Anvil. With 1 and 2 in place, a limit hit is a short Anvil
restart instead of a host OOM and an outage.

## Verification

- Unit tests for every routing rule in 1; an integration test with a fake
  archive and a fake Anvil asserting that no pre-pin read reaches Anvil.
- Policy and `test:fork-startup` tests for the holder topology and the limit.
- On staging: `kill -9` Anvil and confirm the other containers stay up and the
  RPC returns on its own; run the indexer for 24 h and confirm Anvil stays
  well under the limit.

## Delivery

1. Restore staging now: recreate caddy, backend and gateway against the running
   Anvil (Anvil untouched).
2. PR: proxy routing (supersedes PR #7's routing commit); deploy with a
   `version` restart through the restart workflow.
3. PR: namespace holder and memory limit; deploy with a `config` restart.
4. PR: PR #7's `deployment-access` change on its own, with the CI report fix
   (`report-model.mts` still lists that check for PRs).

## Later, if needed

Host supervisor for hung Anvil, shorter checkpoint interval, off-host backups,
external uptime probe. Separate follow-ups: the populate failure
(`BATCH_OUTCOME_UNREADABLE`) and the state file growth (21.8 → 139 MB).

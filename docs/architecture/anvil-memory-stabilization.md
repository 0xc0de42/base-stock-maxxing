# Anvil staging memory stabilization — implementation plan

Status: explicitly requested planning artifact for review. No runtime change is
authorized by this document. Replace it with the resulting architecture notes
(FORK-RUNTIME.md, LIGHTSAIL-DEPLOYMENT.md) once the work lands.

## Evidence (2026-12-23 UTC)

- At 02:41 the kernel's global OOM killer terminated Anvil (anonymous RSS
  3,223,736 KiB) on the 4 GB Lightsail host (3.74 GiB usable, no swap). No
  container has a memory limit.
- Docker restarted Anvil (restart count 1). Backend, gateway and Caddy run with
  `network_mode: service:anvil` and stayed attached to the dead container's
  network namespace: ports 80/443 refuse connections, the backend reports
  unhealthy and cannot reach Anvil. This is the whole outage; the backend has
  no separate fault.
- Anvil was started 2026-12-22 13:16 by the `upstream` restart (PublicNode →
  Alchemy). Between then and the kill the local chain advanced by one block
  (73277846 → 73277847). Local chain history cannot account for 3 GiB.
- Isolated since its restart, Anvil idles at 268 MiB RSS.

## Root cause (measured)

The same Base Anvil binary (1.6.0-v1.5.1, staging flags, forked from Alchemy at
73277761) was driven with the backend indexer's call shapes at distinct
historical blocks:

| Call | Retained per distinct historical block | Growth |
|---|---|---|
| `eth_getBlockByNumber` | ~135–280 KiB | Linear, never released |
| `eth_getBlockReceipts` | ~90–110 KiB | Linear, never released |
| `eth_getLogs` | ~50 KiB | Small |
| `eth_call` at a historical block | ~0 | Flat |

Anvil keeps every upstream block and receipt it fetches in memory with no
bound. The Clanker history worker (`backend/src/catalog/indexer`) scans Base
history up to the fork pin through Anvil: `eth_getLogs`, then
`eth_getBlockByNumber` and `eth_getBlockReceipts` per block with launches.
About 13,000 such blocks reach 3.2 GiB. Before the Alchemy switch PublicNode
refused these archive reads, so the cache never grew.

No Anvil flag bounds this cache: `--memory-limit` caps one EVM execution;
`--prune-history`, `--max-persisted-states` and `--transaction-block-keeper`
govern the local chain's own states and blocks.

## Design: route pre-pin history around Anvil

Route in the Anvil-side RPC proxy, not in the backend.

```
backend / gateway ──► 127.0.0.1:8545  local-rpc proxy (scripts/demo/local-rpc.cts)
                               │
               ┌───────────────┴────────────────┐
     historical read ≤ pin              everything else
               │                                │
   archive upstream (no cache)        Anvil 127.0.0.1:18567
```

Why the proxy:

- The archive URL already lives only in the Anvil container. The backend
  runtime config rejects `BASE_FORK_UPSTREAM_RPC_URL`, and
  `tests/integration/fork-startup.test.mts` asserts archive access stays out of
  the servers. Routing in the backend would break that security boundary.
- The proxy already classifies every call by its block reference (pinned vs
  exclusive vs submission). Routing extends that classification.
- No backend change: every client of port 8545 is protected, including
  gateway reads and future readers, not only the indexer.

### Routing rules

Blocks at or before the fork pin are identical upstream and on the fork, so
reads pinned to them are answered upstream. Everything else goes to Anvil.

| Request | Route |
|---|---|
| `eth_getBlockByNumber`, `eth_getBlockReceipts` with height ≤ pin | Archive |
| `eth_getLogs` with numeric `toBlock` ≤ pin | Archive |
| `eth_call`, `eth_getCode`, `eth_getBalance`, `eth_getStorageAt`, `eth_getTransactionCount` at height ≤ pin | Archive |
| `eth_getTransactionReceipt`, `eth_getTransactionByHash`, `eth_getBlockByHash` | Archive first; return it only if its block number ≤ pin, otherwise ask Anvil |
| `eth_getLogs` spanning the pin, or with `fromBlock`/`toBlock` tags | Anvil (unchanged) |
| `latest`, `pending`, `safe`, `finalized`, any height > pin | Anvil |
| `eth_chainId`, `net_version`, `anvil_*`, `evm_*`, submissions, unknown methods | Anvil |

- A JSON-RPC batch goes to the archive only when every call in it routes
  there; otherwise the whole batch goes to Anvil. The proxy never splits a
  batch, as today. The indexer's batches are homogeneous.
- Responses from the archive pass through unchanged. The proxy checks that
  the chain behind the archive is Base (8453) and that the pin hash matches at
  startup; it refuses to route on mismatch and logs a stable code.
- Archive failures surface to the caller as JSON-RPC errors. The proxy never
  silently falls back to Anvil for a pre-pin read, because that would
  reintroduce the growth.
- Upstream URL and key are never logged; errors use the existing redaction.

### Throughput budget

Anvil (`--compute-units-per-second 300`) and the proxy share one Alchemy
allowance (Free plan: 300 CU/s). Split it: start with Anvil 200 CU/s and the
proxy 100 CU/s through a token bucket in the proxy, configured as
`ANVIL_COMPUTE_UNITS_PER_SECOND` and a new `ARCHIVE_COMPUTE_UNITS_PER_SECOND`
with a policy check that their sum is ≤ 300. The proxy answers 429 when its
bucket is empty; the indexer already treats 429 as `THROTTLED` and backs off.

## Coordinated recovery of the shared namespace

Docker restarts Anvil in place, but containers joined with
`network_mode: service:anvil` keep the old namespace. Compose's
`depends_on.restart` only applies to Compose operations, not daemon restarts.

Add a host guard, installed and verified by the restart workflow:

- A systemd service (`fusion-netns-guard`) runs a small script that compares the
  network namespace of caddy, backend and gateway with Anvil's current one
  (`/proc/<pid>/ns/net`) every 30 seconds, and reacts to `docker events` for
  Anvil `start`.
- On mismatch it takes `/opt/base-stock/deployment.lock`, skips while
  `deployment.active` exists (a release or restart owns the host), and runs
  `docker compose … up --no-deps --force-recreate --wait backend gateway caddy`
  with the current release's compose files.
- Every action is logged to the journal with a stable code. Releases and
  restarts verify the guard unit is active.

## Memory safeguards

After the routing fix lands, not before (a cap alone turns host OOM into
periodic outages):

- `mem_limit: 2g`, `mem_reservation: 1536m` on `anvil` in `compose.stage.yaml`.
- A 2 GiB swapfile on the host (cheap, Lightsail disk is 9% used), so a spike
  slows Anvil instead of killing it; `memswap_limit: 3g`.
- A container OOM is still a non-graceful stop: state since the last hourly
  dump is lost. The guard recovers the dependents; the restart evidence records
  the head.

Observability without a new stack: the guard also samples Anvil RSS each
minute and logs `ANVIL_MEMORY_WARNING` above 512 MiB and
`ANVIL_MEMORY_CRITICAL` above 1 GiB (idle is 270–300 MiB). Release and restart
evidence include Anvil RSS.

## Restoring staging now

Independent of the fixes, and without restarting Anvil: recreate caddy,
backend and gateway against the running Anvil, then verify the head, HTTPS on
both hostnames and backend health. Until the routing fix is deployed the
indexer will grow Anvil again within hours.

## Implementation slices

| PR | Scope | Tests |
|---|---|---|
| 1 | Proxy routing in `local-rpc.cts`, archive client with token bucket, budget policy in `staging-anvil-env.mts` and `anvil-settings.cts`, docs in FORK-RUNTIME.md | Unit: routing table above incl. batches, hash lookups on both sides of the pin, tags, spanning ranges, 429 budget, no fallback on archive error. Integration: fake archive and fake Anvil assert no pre-pin read reaches Anvil |
| 2 | `fusion-netns-guard` unit and script, install/verify in the restart workflow, memory limits and swap, RSS sampling | Integration with the fake host: guard recreates dependents after an Anvil restart, respects the lease and lock; compose config renders the limits |
| 3 (optional) | `--max-persisted-states` and state file size (21.8 MB → 139 MB since the restart, cause not yet known) | Restart from checkpoint keeps deployed contracts, balances and index cursors |

Manual measurement (not in CI, costs Alchemy CUs): drive 500 distinct
historical blocks through the proxy against a local Anvil and assert Anvil RSS
grows by less than 50 MiB. The same run straight against Anvil reproduces the
growth.

## Rollout and rollback

1. Restore staging (above).
2. Merge PR 1; the next master release deploys the proxy (it runs in the Anvil
   container image, so it needs a `version` restart through the restart
   workflow, which backs up state and cache first).
3. Observe 24–48 h: Anvil RSS stays under 512 MiB while the indexer runs;
   indexer progress continues; no OOM in the journal.
4. Merge PR 2; install the guard and limits through the restart workflow.
5. Rollback: restart with the previous image through the same workflow; its
   backup holds the matching state and cache.

## Open questions

- The release populate phase failed with `BATCH_OUTCOME_UNREADABLE` on
  2026-12-22; investigate separately.
- clanker.world priority pages can name launches after the pin. Receipts after
  the pin are already rejected by the indexer (`receiptEvents`); with routing
  they go to Anvil and are rejected the same way. Confirm in PR 1 tests.

## Non-goals

No instance upgrade, EC2 migration or new monitoring stack. Lightsail size,
gateway, Caddy and firewall stay as they are.

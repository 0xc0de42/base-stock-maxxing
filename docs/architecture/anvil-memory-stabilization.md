# Anvil staging memory stabilization — preliminary proposal

Status: draft for review; no runtime changes authorized by this document.

## Evidence (2026-12-23 UTC)

Lightsail Tokyo: 2 vCPU, 4 GB nominal RAM (3.74 GiB usable), 80 GB SSD. CPU typically 11–14%; disk 9% used. At 02:41 UTC the kernel global OOM killer terminated Anvil (anonymous RSS 3,223,736 KiB, ~3.07 GiB). At 07:46 UTC Anvil had restarted once and was healthy; container memory 272.4 MiB, backend 100.7 MiB (unhealthy), gateway 39.6 MiB, Caddy 27.3 MiB. All four containers have no configured memory cap. Host swap absent; available RAM 2.8 GiB. Chain volume 133 MB, catalog 19 MB, cache 3.3 MB. Internal cause of Anvil growth and backend health failure remain unverified.

## Proposed configuration

| Setting | Observed current | Candidate |
|---|---|---|
| Anvil hard memory cap | Unlimited | 2 GiB |
| Soft reservation | Not verified | 1.5 GiB |
| Swap | Host disabled | Container memory+swap limit 2 GiB |
| CPU | No bottleneck observed | No new limit |
| Mining | Unknown | On-demand if indexing/time semantics permit |
| Historical states | Unknown | 128 blocks initially |
| Transaction block keeper | Unknown | 256 initially, subject to indexer catch-up needs |
| Fork block | Unknown | Pin and retain same upstream fork |
| RPC CU/s | Unknown | 330 if consistent with shared Alchemy budget |
| Tracing | Unknown | Off unless required |
| Checkpoint interval | Unknown | 900 seconds, subject to dump memory cost |
| Checkpoint retention | Unknown | 24h rolling recovery copies, retain known-good deployment baseline |
| RPC cache | Cache volume exists; purpose unverified | Persist upstream cache on SSD |
| Recycling | One observed restart | Only if needed after profiling |

Compose candidate: mem_limit: 2g; mem_reservation: 1536m; memswap_limit: 2g; restart: unless-stopped (verify existing policy). Soft reservation is not a hard threshold. A hard cap protects the host but may cause container OOM. Validate installed Anvil CLI semantics, including pruning, state dumps and historical RPC compatibility; do not assume pruning bounds all caches or that disk dumps preserve full history.

## Investigation before implementation

- Capture installed version, effective arguments (redact RPC secrets), Compose source, mounts, restart policy and health checks.
- Measure process RSS, cgroup memory.stat/current/events, block height growth, RPC method rates, snapshot use, state/cache file sizes and dump-time peaks.
- Inspect backend health output and logs; determine whether failure is caused by Anvil restart, indexer cursor mismatch or another issue.
- Verify fork pin, persisted deployment addresses, chain ID and SQLite cursor consistency. Preserve known-good state and database before any restart.
- Determine required historical log/receipt/state query window from backend and E2E tests; adjust candidate retention accordingly.

## Implementation and verification gates

1. Review diagnostics and confirm flags against the pinned Foundry version.
2. Apply memory cap and minimal compatible history/mining changes in a separate implementation PR; keep existing Lightsail size, gateway, Caddy and firewall.
3. Ensure backend reconnects after restart and handles chain rollback or missing history explicitly; never silently discard persisted user/test data.
4. Test restart from checkpoint with same pinned upstream fork, verify deployed contracts, balances, indexer consistency and full Fusion E2E demo.
5. Observe for 24–48h including representative load and idle time. Targets: no host/container OOM, normal Anvil below 1.2 GiB, warning at 1.5 GiB, investigate at 1.75 GiB, healthy backend, no unnecessary idle blocks. Track memory trends and checkpoint peaks.
6. Only introduce controlled recycling if growth remains; checkpoint and verify before restart. Roll back configuration and restore matched chain/database backups if recovery fails.

## Non-goals

No instance upgrade, EC2 migration, new monitoring stack, swap expansion or scheduled recycling by default. Lightweight host metrics and SSM registration are optional operational follow-ups, not prerequisites to the memory fix. No live deployment or configuration change in this documentation PR.

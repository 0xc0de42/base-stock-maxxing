# Anvil staging memory stabilization — preliminary proposal

Status: draft for review; no runtime changes authorized by this document.

## Evidence (2026-12-23 UTC)

Lightsail Tokyo: 2 vCPU, 4 GB nominal RAM (3.74 GiB usable), 80 GB SSD. CPU typically 11–14%; disk 9% used. At 02:41 UTC the kernel global OOM killer terminated Anvil (anonymous RSS 3,223,736 KiB, ~3.07 GiB). At 07:46 UTC Anvil had restarted once and was healthy; container memory 272.4 MiB, backend 100.7 MiB (unhealthy), gateway 39.6 MiB, Caddy 27.3 MiB. All four containers have no configured memory cap. Host swap absent; available RAM 2.8 GiB. Chain volume 133 MB, catalog 19 MB, cache 3.3 MB. Internal cause of Anvil growth and backend health failure remain unverified.

## Proposed configuration

Repository baseline verified on master at aeeee0a76c2fb1ec4b811676826440326d5a8481: deploy/env/stage/anvil.env.example, deploy/compose.yaml, deploy/compose.stage.yaml, scripts/demo/runtime.cts, scripts/demo/anvil-settings.cts, scripts/demo/base-anvil.cts and scripts/deploy/staging-anvil-env.mts. These establish intended configuration, not the effective environment of the running host.

| Setting | Repository baseline / host evidence | Candidate |
|---|---|---|
| Anvil hard memory cap | Unlimited (host confirmed) | 2 GiB |
| Soft reservation | Not configured in Compose | 1.5 GiB |
| Swap | Host disabled | Container memory+swap limit 2 GiB |
| CPU | No Compose limit; no bottleneck observed | Unchanged |
| Binary | Base Anvil v1.5.1, checksum pinned | Unchanged |
| Mining | No interval/no-mining flags; default automine | Unchanged |
| Historical persistence | --preserve-historical-states enabled | Evaluate disabling only if restart/indexer requirements permit |
| Max persisted states | 20000 | 128 candidate; validate semantics and history requirements |
| Transaction block keeper | Not explicitly configured | 256 candidate if supported and compatible |
| Fork block | Pinned from /demo/fork.json; actual number not inspected | Preserve existing pin |
| RPC CU/s | 300; deployment policy enforces ceiling of 300 | 300 |
| Tracing | No explicit tracing flags | Unchanged |
| State path | /demo/chain/state.json | Unchanged |
| Checkpoint interval | 3600 seconds | Keep 3600 initially; evaluate shorter interval only if dump peaks and recovery justify it |
| Checkpoint retention | No rolling TTL in launcher | Evaluate 24h recovery copies; retain known-good baseline |
| RPC cache | /cache, keyed by pin, origin and binary | Unchanged |
| RPC serialization | Enabled; read concurrency 1, post-write delay 400 ms | Unchanged |
| RPC timeout / retries / backoff | 4500 ms / 4 / 1000 ms | Unchanged |
| Accounts | 20 | Unchanged |
| RPC bind | Loopback, proxy 8545, internal 18567 | Unchanged |
| Restart policy | unless-stopped in stage Compose; one host restart observed | Unchanged |
| Stop grace | 120 seconds | Unchanged |

Compose candidate: mem_limit: 2g; mem_reservation: 1536m; memswap_limit: 2g. The existing launcher already uses on-demand mining by default; do not add redundant flags. The 20,000 persisted-state setting is a real configured history limit, not a time budget. It is a primary suspect, not proof of the internal memory-growth mechanism. Distinguish disk-persisted history from in-memory history; verify Base Anvil v1.5.1 behavior before introducing --prune-history, which may conflict with existing historical persistence. Keep the current hourly dump cadence initially to avoid increasing serialization overhead. A hard cap protects the host but may cause container OOM.

Backend, gateway and ingress share Anvil's network namespace. Recreating Anvil requires coordinated service recreation, not just backend RPC retries. Existing manual restart policy requires healthy backend preflight and verifies canonical checkpoint continuity; investigate unhealthy backend and ensure reduced retention remains compatible with that policy before deployment.

## Investigation before implementation

- Confirm live installed version, effective arguments (redact RPC secrets), Compose source, mounts, restart policy and health checks.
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

# Fusion staging CPU audit and implementation plan

31 December 2026 · master `c66b1a7` · Tokyo Lightsail · 2 vCPUs and 4 GB RAM

Start with PostgreSQL and Ponder, then profile the Anvil container. Coordinate the [customer demo](CUSTOMER-DEMO.md) and [CI rollout](CI-OPTIMIZATION.md) so builds, deployments and seed writes are separated from idle measurements.

## Evidence and limits

Only the six indexed Fusion containers were running. Investifi Eight and the rehearsal were stopped. The staging batch had reached funding with zero verified launches. This measures background work and any requests reaching the exposed endpoints. Customer load and a populated fork remain unmeasured.

At 06:09–06:11 UTC three 30-second samples averaged 79.05% steal. The latest five-minute Lightsail burst reading was 0.0159%, with 2,002 MiB RAM available at the host sample end. The backend had a host-only health override of 45s interval, 45s timeout and five retries. Record the effective configuration again after any release.

Two subsequent read-only samples around 06:22–06:24 UTC measured cgroup CPU time divided by elapsed time. 100% means one logical CPU. Severe throttling distorts comparisons with actual compute delivered. Process estimates use Linux user and system ticks sampled once a second and may miss short-lived workers.

| Container | 62.6 s | 36.5 s |
| --- | ---: | ---: |
| PostgreSQL | 66.2% | 75.6% |
| Anvil including Node | 59.9% | 50.3% |
| Ponder | 24.8% | 20.8% |
| Backend | 18.6% | 21.3% |
| Reader | 9.5% | 11.2% |
| Caddy | 9.0% | 8.8% |

- PostgreSQL processes for `chain_reader` and `fusion` accounted for approximately 29.4 and 29.2 CPU percentage points in the first sample, then 32.2 and 36.3. Ponder tables are also queried by other roles. Attribute work by caller before modifying Ponder.
- In the first interval between database snapshots, PostgreSQL reported 359 commits, zero rollbacks, 92,192 buffer hits and two blocks read. The snapshots bracket the CPU window and include measurement queries. The Ponder checkpoint and source tables recorded 8,963 and 6,768 index scans. The verified head table recorded 1,754 sequential scans of one row each. Route resolution recorded 477 sequential and 1,477 index scans. Asset observations recorded 272 row mutations in the first interval and zero in the second. Scan counts alone cannot establish a slow query or a missing index.
- In the second window, Node processes without a health argument used about 45.3 CPU percentage points inside Anvil. The native binary used 4.0 and identified Node health checks used 0.9. Confirm by PID and stack trace before changing the fork or probe.
- Statement statistics were unavailable. No PostgreSQL settings, services, limits or stored data were changed for this audit.

## A. Establish a reproducible baseline

- [ ] Add a read-only sampler for cgroup v2 usage, per-PID ticks, host steal, memory, health failures, fork height and PostgreSQL database, table and index counters. Capture UTC times, restart IDs, revision, generation and workload. Discard intervals crossing a reset or restart. Keep exports free of credentials, SQL literals, wallet data and RPC payloads.
- [ ] Repeat three ten-minute windows per scenario on an isolated comparable host. Test a quiet head, a populated fork, active browsing and a controlled block advance. Track request rate, CPU seconds per minute, CPU per new block, p50/p95 latency, queue depth, head lag and evidence age. Compare like burst and steal conditions.
- [ ] Reproduce with the same schema, grants and fixtures. Enable pg_stat_statements on the isolated database if needed. Keep the live database online. Rank normalized statements by role, calls and total execution time. Inspect representative read plans with EXPLAIN (ANALYZE, BUFFERS) on the fixture only.

## B. PostgreSQL and Ponder

- [ ] Trace reader observation refreshes and backend readiness, route and stock checks to query IDs. Compare calls per unchanged head and writes per freshness interval. Inspect [reader storage](../../packages/indexer/reader/store.ts) and [stock checks](../../packages/indexer/reader/stock-check.ts). Investigate duplicate reads, stale jobs, repeated joins and unneeded updates before adding indexes.
- [ ] Separate Ponder ingestion from reads of its published views. Measure chain polling, SQL requests, checkpoint queries and retries with one consumer at a time on the fixture. Compare the [Ponder configuration](../../packages/indexer/ponder.config.ts) with observed block arrival rates.
- [ ] Test one change per benchmark. Candidates include sharing identical in-flight reads, batching related reads and bounding idle retries. Preserve time-based freshness even at an unchanged head. Invalidate on new blocks, reorgs and generation changes. Keep failed or missing evidence unavailable.
- [ ] Cover query results, expired routes, stale stock evidence, reorgs, restart, replay and publication. Compare ready sets and prices at the same block and time. Run indexer type checks, lint, tests and the affected database and integration suites.

## C. Anvil and probes

- [ ] Attribute CPU to the launcher, RPC queue, wallet listener, probes and native PID. Count methods by caller, latency, retries and queue saturation. Use short local CPU profiles on the fixture. Keep the private RPC private.
- [ ] Correlate polling and health invocations with CPU spikes. Test deduplicating identical safe reads within a canonical block and using a smaller probe entry point only where measured. Preserve signer isolation, origin restrictions, receipt handling, fork checks and the final order simulation. Never merge writes.
- [ ] Test stalled and recovering dependencies, expired evidence, a fork restart and lost responses. Compare the committed [Compose checks](../../deploy/compose.yaml) with the host override. Obtain repeated passing probes and demonstrate that real faults still fail before committing a schedule change.

## Acceptance and rollback

Proposed initial target is at least 30% less idle CPU time at matched capacity, with no more than 5% p95 latency regression under the same active load. Require matching canonical results, no lost writes, no stale listings and no sustained backlog. Record raw samples, changes and confidence limits. If a check fails, revert the individual change and repeat the baseline. Preserve the current fork and journals. Compare a larger instance only after measuring the remaining sustained demand. Keep Investifi stopped during all comparisons.

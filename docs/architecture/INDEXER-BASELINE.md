# Fusion indexer baseline

The [reviewed fixture](../../tests/unit/baseline/reference.json) records the legacy behavior at `5c23dfa` on Node 24.14.1. Its only source is `offline-fixture`. Staging acceptance remains open.

## Reproduce

Use the repository setup on Node 22 or 24, including the contracts dependencies for the existing vault fixture. From the repository root run

```sh
npm run test:baseline
npm run baseline:verify
node --import ./scripts/register.mjs scripts/baseline/run.mts budgets
```

To compare a saved run, use a private temporary file outside the checkout. Capture prints JSON to stdout. The legacy in-memory SQLite warning can appear on stderr.

```sh
report=$(mktemp)
npm run --silent baseline:capture > "$report" && npm run baseline:verify -- "$report"
```

No server, keys, remote calls or operator files are involved. The tool reads committed fixtures and uses disposable in-memory stores. It emits selected fields through strict schemas and returns only error codes for rejected input. Verification fails for malformed data or any difference in the deterministic evidence, including a changed anchor, order, zero replacing a gap or a lost exact fraction. It reports timing and provider counters separately. Review any reference change independently. Never replace it with private data.

## What was observed

| Workload | Scope and result |
| --- | --- |
| Stock picker | The v1 load handler used all 136 listed stocks, sorted by the existing picker default. Pages contained 50, 50 and 36 rows. The injected route fixture accepted the 41 reviewed pools, producing 41 unverified rows followed by 95 unavailable rows with reason `route-unavailable`. Exact search returned the correct state for one of each. A real executor's stock support remains unmeasured. |
| Vaults | The [vault fixture](../../tests/unit/catalog/fixtures/vault.mts) used chain 31337, Base pin 68,001,374, two V5 factory starts at 68,001,375 and a rechecked head at 68,001,378. The report records the corresponding hashes. Three vaults yielded raw supplies and holdings, including a child position, three exact backing fractions, and one chart point each. The fixture funder's settlement balance was 10,000,000 raw units. |
| History | Each vault recorded 1.0 USDC direct volume, zero nested and internal volume and a combined 3.0 USDC over 24 hours. All 1, 4, 12 and 24 hour, 7 day and since-launch changes were unavailable due to insufficient history. |
| Health and failures | Injected readiness returned 200 or 503 `FORK_UNAVAILABLE`. Malformed load and unknown continuation returned 400 `INVALID_QUERY` and 409 `STALE_CURSOR`. |
| Clanker | A separate [recorded v4 event](../../tests/unit/catalog/fixtures/clanker-logs.json) pins a one-hour sample at Base block 31,526,724. The exclusive lower timestamp is 1,749,839,195 seconds and the inclusive upper timestamp is 1,749,842,795. The legacy search and sweep used simulated probes. One pass enabled exact and ticker search. A failed sale hid both. An earlier v3.1 event produced no match and zero probes. No legacy inventory or counts enter parity. This sample cannot establish complete archive coverage. |

One cold and 20 sequential warm stock requests measured in-process handler latency through response JSON parsing. The saved observation was 32.735 ms cold, 10.911 ms warm p50 and 19.235 ms warm p95 using nearest rank. These timings vary with host load. They serve as observations only. The separate fixture provider received 72 calls, 16 block reads, 3 log reads, 2 network checks and 2 sends, including the harness checks. These method counts carry no measured upstream usage.

## Release budgets and missing evidence

- Allow zero deterministic parity differences, zero API blockchain calls, zero historical state reads on the pruned fork and zero repeated discoveries for a valid saved path.
- For a paired comparison on the isolated populated copy, require candidate API p95 at or below the measured legacy p95 for the same workload, head, concurrency and cache state. Freeze the legacy measurements before comparisons. Require no increase in readiness time, lag or recovery time on equivalent runs. Missing measurements leave these checks open.
- The 30 December 2026 migration review recorded a 10-block provider limit and rejection at 11. Its fixed Base interval was 73,259,762 through 73,277,761 inclusive, following the excluded cutoff block. Its empty 18,000-block Ponder 0.18.10 experiment used 1,806 log requests and 32 block reads cold. At 60 and 20 CU respectively the estimate is 109,000 CU. Restart and a new generation with unchanged filters and a warm cache each used zero log requests and 12 block reads, or 240 CU. Budget a cold scan if cache reuse is unverified. These are prior empty-range estimates. They exclude launch density, retries, enrichment, live reads and fork cache misses.
- Keep shared account consumption below 24 million CU per 30 days and sustained throughput below 240 CU/s, preserving 20% against the review's 30 million CU and 300 CU/s assumptions. Recheck actual allowance, method rates and rolling limits before release. Reconcile dashboard deltas for cold sync, restart, rebuild, idle and representative daily traffic. Include direct archive calls, upstream fork misses and other users of the account exactly once.

The budget command reports absent staging evidence as `none`. No account allowance, populated deployment-to-head receipt coverage, pruned rebuild cost, restore timing, production-like API latency or staging stock eligibility was measured here. Staging remains read-only during development. Keep any existing checkpoint, matching manifests and journals private. Conduct recovery and load measurements only on an isolated copy. Verify chain identity, pin and canonical head hashes before comparing balances, receipts, marks and gaps. A missing required receipt or conflicting hash blocks coverage. Preserve absent valuation observations as gaps.

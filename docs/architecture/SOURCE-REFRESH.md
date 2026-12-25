# Public source refresh and registration

Collections are isolated by configured factory and execution instance. Each of
Fusion, Clanker and Stocks has its own cache and in-flight read. Requesting
Fusion alone does not wait for an external feed already running for another view.
Only explicitly configured factories acquire providers; a bundle validates each
issuance model, chain, settlement token and unique factory. The bundle's explicit
default venue remains first. Next and the catalog use the same file resolver.
A standalone deposit index is self-contained. Native files and bundles may
specify an embedded `indexDeployment`, a sibling `index-deployment.json`, or
both. When both are present, the validated configurations must match after
address normalization. Remove one copy or reconcile the settings if the
resolver reports `DEPLOYMENT_CONFLICT`. A malformed copy also blocks loading.

## Active refresh policy

| Work | Policy |
| --- | --- |
| Registration/source Fusion slice | Five-second cache and active refresh cadence |
| Active lease | Thirty seconds after a user Fusion read; timer reads do not renew it |
| Valuation | First nonempty registry starts a background pass. Regular passes start at most once per sixty seconds by default. New registrations can trigger an earlier pass. |
| Valuation override | `FUSION_VALUATION_INTERVAL_MS`, integer milliseconds from 15,000 through 120,000; invalid configuration is rejected |
| Clanker feed | Thirty-second cache with a five-second retry on failure |
| Stocks | Thirty-second cache of 41 Aero pool observations and 136 Base supplies. The [issuer snapshot](CATALOG-SERVER.md#coinbase-cstocks) changes only on manual import and backend rebuild. |
| Fusion observation freshness | Original observation time plus configured interval and twenty-second refresh allowance (eighty seconds by default); older canonical marks are explicitly stale |
| Retained valuation/provider fallback | At most five minutes; failure and reuse never renew an observation timestamp |

At most one warm registration job and one valuation pass run per factory instance.
For load-v2 bootstrap and fresh queries, the backend compares the cached Fusion
checkpoint hash with the latest execution head. A newer head can therefore
trigger a registry read inside the five-second cache window. Newly discovered
shares take priority over visible rows in the next valuation pass. If a pass
is running, additions wait for it to finish.

Deposit vault registration reads the image alongside identity verification with
a 250 ms image budget per vault. A missing image leaves the share visible and
valuation can supply it later. Verified images survive price expiry. Registration
does not wait for nested backing or spot pricing. Newly
verified rows have unavailable metrics until pricing completes. Partial valuation
passes preserve earlier canonical rows with their own expiry rather than clearing
progress. A delayed refresh beyond the twenty-second allowance returns stale observations; it does
not fabricate zero backing or lose prices simply because the refresh interval
elapsed. Expired marks become unavailable. Each materialization re-evaluates
freshness, including requests within an external source's cache TTL.

A valuation already in flight may finish after inactivity. The active timer does
not start further work after its lease expires. Process shutdown drains HTTP
requests and bounds remaining read-only provider work to five seconds.

## Bounds and canonicality

Each Fusion registry scan attempts at most 64 windows of up to 2,000 blocks.
Results with at least 10,000 logs trigger a smaller window. A single block at
that limit returns `REGISTRY_LIMIT` and leaves the checkpoint unchanged.
The scanner retains all canonical registrations and the latest 64 checkpoints
in memory. Every window checks its end hash, preceding checkpoint and the
hashes of blocks containing interior logs. Reorgs rewind to a surviving checkpoint.
Loss of retained ancestry restarts at the deployment block. Registration and
valuation scans serialize checkpoint mutation.

Setting `CLANKER_INDEX_FILE` to a filesystem path also enables a sibling SQLite
database at `${CLANKER_INDEX_FILE}.fusion.sqlite` in WAL mode. A single row commits
each verified range, its ending hash, creation logs and observed block times.
Chain, emitting factory, deployment block and event topic scope those records.
On restart the scanner validates contiguous coverage and replays events through
the same factory decoder. A malformed range forces a rescan from that range.
The execution RPC confirms the surviving checkpoint before publication. Factory
and share verification still runs against the current execution head.

### Fork replacement

The indexed demo checks both the saved Base block from `/demo/fork.json` and the local
factory deployment block. The Base pin identifies the source snapshot. The
factory address and local deployment block hash identify the execution instance.
Two forks can share the same Base pin and chain ID while having different
deployment hashes.

Concurrent requests share a fork check, including provider-only reads. The local
RPC can queue behind wallet and valuation requests, so origin and checkpoint
checks allow up to fifteen seconds. A successful origin check starts a five-second
freshness window. A long request rechecks an expired probe before returning.
A missing origin, timeout or wrong pin blocks publication. The next request can
retry immediately. The scanner can resume only after the same fork is verified.
A changed deployment hash creates a
fresh reader, scanner and caches. In-flight reads from the previous instance
fail with `STALE_CURSOR`. When the browser observes a new execution instance,
it discards active and inactive catalog snapshots and restarts discovery.

A verified launch invalidates the newest Markets, Fusion and All snapshots.
When Markets is inactive, the browser starts one default Markets read with
a fifteen-second deadline. Returning to Markets reuses that request or its
verified result. Active searches keep their own results. If a listing lags,
the active view retries briefly and preserves its existing rows. A verified
receipt alone never inserts a market row.

Within one instance, cached valuations still require canonical network, origin,
checkpoint and metric blocks. A replaced block cannot supply fallback prices.
These checks affect catalog data only. Preserve the fork volumes and transaction
journals when [changing the local runtime](CLANKER-VAULT-DEMO.md#repeatable-indexed-preset).

### Provider and valuation bounds

The [indexed load path](CLANKER-INDEX.md#indexed-load-requests) pages verified
launches independently of the provider feed. External feed enumeration is
bounded to sixteen pages, with twenty rows per paged
provider response and 136 listed Stocks rows. Cooperative scanning stops after
twenty seconds and waiting after thirty-five seconds. Exact Clanker address
lookups use at most ten address searches and one page per address, bounded to twelve
seconds. Native metrics use four workers and an eight-second scheduling budget;
deposit valuation uses four workers, bounded nested recursion, and stored routes.
After a partial pass on a verified canonical block, deposit valuation resumes
by vault address. New registrations cannot shift a saved array index and starve
older entries. The valuation cursor has no effect on public list order.
Already-issued reads retain their transport deadlines.

## Measured local cost

A read-only comparison on the existing 96-portfolio local deployment on
2026-12-11 retained every identity, valuation, backing amount and image. The old
full reader used 2,735 RPC methods in 5.74 seconds; the incremental reader's full
valuation used 2,837 in 5.62 seconds. Cold identity verification used 809 methods in
499 ms; a subsequent registration scan used 17 methods in 80 ms. These are RPC
method counts, not batched HTTP request counts or production latency guarantees.

A fifteen-second valuation interval would average about 189 methods/second for
that fixture while continuously active. The default sixty-second interval reduces
that estimate to about 47 methods/second, plus registry and canonicality checks.
The lower bound is an explicit operator opt-in. Provider quotas and real network
latency must still be measured for a production deployment; the fixture establishes
local parity and the need to keep pricing separate from readiness.

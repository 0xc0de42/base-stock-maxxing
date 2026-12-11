# Public source refresh and registration

Collections are isolated by configured factory and execution instance. Each of
Fusion, Clanker, Bankr and Stocks has its own cache and in-flight read. Requesting
Fusion alone does not wait for an external feed already running for another view.
Only explicitly configured factories acquire providers; a bundle validates each
issuance model, chain, settlement token and unique factory. The bundle's explicit
default venue remains first. Next and the catalog use the same file resolver.
A standalone deposit index is self-contained. Native files and bundles may
specify an embedded `indexDeployment`, a sibling `index-deployment.json`, or
both. When both are present, the validated configurations must match after
address normalization. Remove one copy or reconcile the settings if the
resolver reports `DEPLOYMENT_CONFLICT`. A malformed copy also blocks loading.
Public Bankr reads do not enable Bankr launches.

## Active refresh policy

| Work | Policy |
| --- | --- |
| Registration/source Fusion slice | Five-second cache and active refresh cadence |
| Active lease | Thirty seconds after a user Fusion read; timer reads do not renew it |
| Valuation | First registration starts one background pass; subsequent passes start at most once per sixty seconds |
| Valuation override | `FUSION_VALUATION_INTERVAL_MS`, integer milliseconds from 15,000 through 120,000; invalid configuration is rejected |
| Clanker, Bankr | Independent thirty-second caches with a five-second retry on failure |
| Stocks | Thirty-second cache of 14 Aero pool observations and Base supplies. The [issuer snapshot](CATALOG-SERVER.md#coinbase-cstocks) changes only on manual import and backend rebuild. |
| Fusion observation freshness | Original observation time plus configured interval and twenty-second refresh allowance (eighty seconds by default); older canonical marks are explicitly stale |
| Retained valuation/provider fallback | At most five minutes; failure and reuse never renew an observation timestamp |

At most one warm registration job and one valuation pass run per factory instance.
Registration does not await image reads, nested backing or spot pricing. Newly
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

Each registry scan advances through at most 64 windows of 2,000 blocks, retaining
progress across requests. It retains at most 20,000 canonical registrations and
64 checkpoints. Every window checks its end hash, preceding checkpoint and the
hashes of blocks containing interior logs. Reorgs rewind to a surviving checkpoint;
loss of retained ancestry restarts at the deployment block. Failed windows never
advance the checkpoint. Registration and valuation scans serialize checkpoint
mutation while their remaining work progresses independently.

Fork origins are checked on the five-second cadence before publishing even
provider-only data. A long request rechecks an expired origin probe before returning.
An origin replacement creates a new reader, identity cache, scanner and valuation
cache; an old in-flight response is rejected. Cached valuation reuse validates
network, origin, checkpoint and metric block hashes. Failed validation drops marks,
and a replaced-block read cannot fall back to orphaned data.

External enumeration is bounded to sixteen pages, with twenty rows per paged
provider response and 14 curated Stocks rows. Cooperative scanning stops after
twenty seconds and waiting after thirty-five seconds. Exact Clanker/Bankr address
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

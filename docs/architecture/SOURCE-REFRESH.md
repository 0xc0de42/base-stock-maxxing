# Refreshing indexed asset data

The API reads an already indexed deployment. Ponder records replayable
chain facts, the private reader observes live state, and Fusion commits
derived work in PostgreSQL. A browser query never starts a history scan
or waits for route discovery. See the [runtime](INDEXER-RUNTIME.md) for
process permissions and the [catalog server](CATALOG-SERVER.md) for HTTP
status codes.

## Active refresh policy

| Work | Trigger and limit |
| --- | --- |
| Local events | Ponder checkpoints each execution block, including empty blocks. The [consumer](../../backend/src/indexing/consumer.ts) subscribes to progress over SSE and catches up on startup and renewal. Its default renewal interval is 60 seconds. |
| Base launches | One [bounded interval](CLANKER-INDEX.md#index-start-block) ending at the verified pin. New local blocks and catalog refreshes leave that interval fixed. |
| Execution head | The [reader](../../packages/indexer/reader/main.ts) schedules verification every five seconds. Its head lease expires 30 seconds after verification, even on a quiet chain. |
| Stock eligibility | At a newly verified head, sample `assetKind` and `totalSupply` for listed stocks. At the same head, retry missing observations and reuse successful reads. |
| Vault valuation | Sample up to 128 known vaults per page. Continue a paged scan after five seconds. After the last page wait `FUSION_VALUATION_INTERVAL_MS`, 60,000 in the templates and valid from 15,000 through 120,000. |
| Fusion work | On consumer synchronization and after 15 seconds idle, the [worker](../../backend/src/indexing/workers.ts) checks the head, reconciles changed launch or execution coverage, refreshes verifier evidence where supported and drains pending valuation samples. |
| Saved routes | The reader services durable pending work on notifications and timed wake-ups. A passing check lasts at most 120 seconds from the attempt start and only at the verified execution hash. A fresh check can be scheduled 30 seconds before expiry. |

Verification age uses wall time. Historical valuation and volume use block
time. A quiet head can remain valid for hours as long as the reader keeps
verifying it. The API also requires a fully drained local cursor reconciled
within 120 seconds at that exact head. A cursor proves scheduled work.
Inspect job failures and the oldest pending block separately.

## Bounds and canonicality

The [consumer protocol](INDEXER-RUNTIME.md#consumer-and-database-boundary)
requests 64 log rows per page by default and completes the last transaction
up to 256 rows. Each page commits its cursor, effects, anchors and job intents
in one transaction after checking the published generation and canonical
target. A gap or an oversized transaction cannot advance the cursor.
A failed upstream read preserves progress. On a verified replacement, the
consumer invalidates orphan work and resumes from a common checkpoint or
replays the stream. A late job completion cannot restore an orphan.

The [inventory](../../backend/src/indexing/inventory.ts) shares requested
source reads and merged views within a request, including bootstrap
destinations. Requests that [overlap](../../backend/src/indexing/overlap.ts) at
the same verified checkpoint join a source read that is still running. A joined
result can therefore be older than the request by at most the time that read has
been running. Finished reads are never reused. The API uses repeatable-read
transactions for joined projections. Each request checks its own execution
checkpoint and evidence expiry before returning successful asset data.

The API process opens separate [pools](../../backend/src/indexing/database.ts)
for separate work. All use a three-second connection timeout, a five-second
statement timeout and a two-second lock timeout.

| Pool | Connections | Work |
| --- | --- | --- |
| Consumer | 2 | Event reconciliation and jobs |
| Control | 2 | Readiness, status, checkpoint rechecks and workers |
| Catalog | 3 | Stock, launch and basket reads, with a ten-second client query timeout |

A slow catalog read can delay other catalog reads but cannot take a connection
from a readiness check. Catalog reads stop with the application, not with the
request that started them, so bootstrap can reply first and hydrate later.
Review waiters and route notifications use their own connections.

- The [stock directory](CATALOG-SERVER.md#coinbase-cstocks) changes on manual
  refresh and rebuild. Missing current executor evidence disables buying and
  marks the source stale while preserving every listing.
- [Clanker availability](CLANKER-INDEX.md#route-checks-and-registration)
  requires a saved path and a fresh passing buy and reverse sale. A missing
  registration also requires a live verifier and a passing simulation.
  Refreshing liquidity or quotes reuses the path. No check authorizes a
  transaction.
- [Fusion valuation](NESTED-HISTORY.md) joins observations to the exact block
  and deployment. The reader can run ahead of the event index. Fusion drains
  the stored observations when coverage catches up. A later page with more
  evidence can complete an earlier partial mark. Unobserved prices remain
  unavailable.

A missing Base stream leaves verified local vaults and stocks available.
Check `coverage.base` for the indexed interval and `routes.progress` for
indexed, resolved, pending and tradable counts when observed. A complete
interval with no tradable rows differs from unavailable coverage. Report
partial enumeration while route evidence remains pending.

## Fork replacement

A pin alone cannot distinguish two local execution histories. Match the
expected profile, instance, runtime, deployment and manifest hashes, chain
scope and index generation. The public execution identity exposes the
factory and deployment hash. A changed binding must pass provisioning and
publication again before the API admits reads or the launcher admits wallet
traffic.

After a deep restore use a fresh Ponder generation. Preserve matching
PostgreSQL data, chain and cache volumes, identity documents, operations and
transaction journals. Verify canonical receipts and logs from deployment
through the recovered head. Never substitute Base history for local events
or infer an unsampled price from current state. Follow the
[fork recovery guide](FORK-RUNTIME.md#persistence-and-recovery) and, on
staging, the [manual workflow](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart).

The client must discard invalid snapshots on `409 STALE_CURSOR` and request
a fresh view. A verified receipt alone cannot add a catalog row. Wait for
the matching index coverage and current eligibility.

## Verification

Use the [isolated fixtures](INDEXER-RUNTIME.md#run-the-isolated-v5-fixture)
for replay, delayed observations and launch bounds. Measure real upstream
use separately, including Anvil cache misses and direct archive reads.
A warm synthetic launch restart cannot establish provider capacity or
recovery of a populated staging fork.

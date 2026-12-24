# Base launch evidence

Set `CLANKER_INDEX_ENABLED=1` and an absolute `CLANKER_INDEX_FILE` prefix. The backend uses the [verified Anvil endpoint](FORK-RUNTIME.md) and separates SQLite files by pin hash. The worker checks local chain 31337 and limits historical coverage to the selected Base fork height. Launch provenance retains source chain 8453.

## Factory reconciliations

The [factory metadata](https://www.clanker.world/api/metadata/factories) identifies
eight Base entries. [Versioned events](../../backend/src/catalog/indexer/events.ts)
pair the exact emitting address with its topic and decode the complete payload.
The first blocks below come from the individual deployment transactions linked
in the table. The event ABIs were checked against the verified contracts in
[Sourcify](https://sourcify.dev/). The [receipt log fixtures](../../tests/unit/catalog/fixtures/clanker-logs.json)
include the originating transaction and block hashes.

| Factory | First block | Token extraction |
| --- | ---: | --- |
| v0 | [19,598,626](https://basescan.org/tx/0x8bf55a4e2fd6cc305615d694702de5817bfc44dbfcc25d1a75a71d7d1118d37a) | TokenCreated data word 0 |
| v1 | [22,963,092](https://basescan.org/tx/0xc9d2143d699626d2417031e6dce3d2cdd01bd8797392b2c8f4f6f448a4777840) | TokenCreated data word 0 |
| v2 | [23,586,651](https://basescan.org/tx/0x99bdf8dc138949ff6a9047486abf8d8c9d523c493c1b57f8f996edb3525dfe6d) | TokenCreated data word 0 |
| v3 | [25,086,724](https://basescan.org/tx/0x23274172cdc71b2ce72296c38eac58ec545b84b388c0372ef84b2d1880ce24c9) | TokenCreated data word 0 |
| v3 presale | [25,086,724](https://basescan.org/tx/0x0c41aad37be35fb2222e1ffb2ed9dd21f9ff01a36befb089f5caa128985f4a91) | Delegates to v3 at finalization |
| v3.1 | [27,733,337](https://basescan.org/tx/0x5eae0343951461e0c45c2c2746a8a5216fa3ac77ee45399a3ecf48cb210daca4) | TokenCreated topic 1 |
| v4 and v4.1 | [31,526,699](https://basescan.org/tx/0x2b49313abe54e44074e1c1bb85bbff1fd61bd01529c7cdc9d9e9009074fe4772) | TokenCreated topic 1 |
| v5 | [53,331,374](https://basescan.org/tx/0x3e8d497dd733d44855f5a7230f355ed73604a75729582fd310442a7b2287de62) | Launched topic 1 |

The [presale implementation](https://sourcify.dev/server/v2/contract/8453/0x71cDc0bDF30F5601fb0ac80Cf1d20B771342C035?fields=sources)
emits PreSaleCreated before there is a token. When sold out it calls the
ordinary v3 factory to deploy. Its own deployment receipt is a negative test.
The [Clanker deployment guide](https://raw.githubusercontent.com/clanker-devco/DOCS/main/references/deployed-contracts.md)
lists 53,331,367 for the v5 rollout. The factory contract itself was created
seven blocks later. Its event omits name and symbol, so the worker requests both
labels separately. Failed or unreadable labels leave address lookup intact.

## Canonical coverage

A single SQLite transaction stores each range, ending block hash and all decoded
events. Adjacent successful ranges form a contiguous segment. The reader reports
the segment containing the [index start block](#index-start-block) separately from the most recent covered block,
retry count, failed ranges and oldest gap. Zero head lag can coexist with incomplete
history. Priority receipts from the provider feed require a successful transaction
and a matching block hash and transaction position. They never mark ranges complete.

The worker alternates head, fork and historical scans. A changed checkpoint
rewinds its range and invalidates older revisions. Address, sorted position and
normalized name indexes support pinned reads. FTS5 trigram search covers terms
of three or more characters. Shorter queries use literal substring matching.
The index trusts the configured RPC to return matching logs. It subdivides
timeouts, explicit range limits and suspiciously round result counts. An
ambiguous single block requires reconciliation against every transaction receipt.
Silent omissions at other sizes remain a provider trust assumption.

## Index start block

`CATALOG_INDEX_FROM_BLOCK` sets the lowest block the index lists, scans and
fetches. Unset, it is the earliest deployment block above (19,598,626), so
production indexes the full history. Set, it must be an integer from that
block through the fork pin. A non-integer stops the backend with
`INVALID_SETTING CATALOG_INDEX_FROM_BLOCK`. A block before the earliest
deployment stops it with `INDEX_START_BELOW_DEPLOYMENTS CATALOG_INDEX_FROM_BLOCK`,
and a block after the pin stops it with `INDEX_START_ABOVE_PIN CATALOG_INDEX_FROM_BLOCK`.
The local indexed preset passes the shell's value to the backend, or leaves it unset.
The [validated bound](../../backend/src/catalog/indexer/startBlock.ts) is passed to
`openClankerIndex`:

1. Coverage, the contiguous segment, gaps, `complete`, checkpoint validation and
   range selection start at the bound. History is complete when one covered
   segment spans the bound through the pin. The worker then only refreshes the
   chain ID, the head and the block at its last checkpoint, which is the pin.
2. Ranges are still filtered by each deployment's own first block.
3. A file written with a lower bound keeps its rows. Coverage is clipped to the
   bound. Launches, failures and covered ranges entirely below it are not listed,
   counted or rescanned. A launch or checkpoint below the bound is rejected.
   [Approved launches](#approved-launches) are the exception: they are recorded,
   listed and counted, but never extend coverage.
4. Provider hints carry a transaction hash but no block. A hinted receipt is
   still read, and its launches below the bound are dropped before their block
   header is requested. Exact lookups of such a token report no launch once
   history is complete. With a raised bound the background rotation omits the
   ascending provider pages, which would otherwise walk the history from the
   earliest launch upward.
5. A hinted receipt that is out of scope for the pin is recorded in the
   `exclusions` table of the per-pin file: `BELOW_START` for a launch below the
   bound, `NO_LAUNCH` for a receipt without a Clanker launch. Neither fails the
   other receipts of its batch, and an exact lookup of either reports no launch
   once history is complete. Later hints for that hash, also after a restart,
   read nothing from the RPC. Each row is a receipt at or before the fixed pin
   that a provider row pointed to, so the table is bounded by the provider's
   tokens in that fixed history. A `BELOW_START` row only applies while its block
   is below the current bound, so lowering the bound reads it again. So does
   approving the launch. A rewind
   removes rows from its block upward. Throttling, timeouts, RPC failures,
   malformed receipts and reorgs are not recorded and are retried. A hash with no
   receipt on the fork, such as a launch after the pin, still fails its batch with
   `INVALID_RESPONSE` and is not recorded. Recording it would grow the table with
   every new launch, and would let the newest-first provider pages, which reset on
   that error, walk every launch after the pin.

## Approved launches

[`approvedLaunches.json`](../../backend/src/catalog/approvedLaunches.json) is the only list of
launches the catalog shows regardless of the index start block. Each entry names a token, its launch
transaction and its block. The symbol is for people reading the file. An entry is an instruction to
read one receipt, never evidence: the launch is recorded only if that receipt passes the checks above
and emits that token. Entries after the fork pin are ignored.

After startup the backend [reads one missing receipt at a time](../../backend/src/catalog/approvedLaunches.ts)
and stops when all are recorded, so a restart reads nothing again. Failed reads are retried after the
others and logged as `catalog.index.retry` with source `approved`. `NO_LAUNCH` there means the receipt
doesn't contain the approved token, so the entry is wrong. It is skipped until the next start.

To change the list, edit the file and deploy the backend. Removing an entry hides a launch below the
bound without deleting its row.

[`clanker-portfolio.mts`](../../tests/integration/clanker-portfolio.mts) proves a listed approved token is
tradable on a running local demo. It registers a route for one that has none, launches a portfolio from it
and two stocks, then buys and sells from a second wallet. It needs `RPC_URL` and `FRONTEND_URL` on
127.0.0.1, sends real fork transactions and uses up one unregistered token per run.

## Launch pair

`launches.pairType` records whether the launch pool pairs with `USDC`, `WETH` or `OTHER`. The load
API returns it as `pairType` on token rows, without an RPC call. The [v4 and v5 events](../../backend/src/catalog/indexer/pair.ts)
name the paired currency. Earlier launches need one read of their LP position at the launch block.

A file written before the column existed gets it empty when it is opened. The
[pair backfill](../../backend/src/catalog/indexer/pairBackfill.ts) then reads up to three launches at a
time, newest first, and skips launches that are not listed. An unreadable launch is deferred for ten
minutes. The API omits `pairType` until it is known. The pair describes the pool. It is not evidence
of liquidity or an executable route.

A release from before this column cannot open a migrated file, because it inserts launches by
column position.

## Local measurement on 12 December 2026

The configured provider rejected the initial 1,000-block request with HTTP 413
and RPC code -32615. It advertised a five-block cap. After adapting, four
five-block samples ending at 22,154,633, 54,476,015, 68,001,374 and 69,438,463
returned 1, 1, 0 and 0 launches respectively. Each ordinary range required
three requests including the two block-hash checks. The v5 sample added one
metadata batch. A burst during initial cap discovery produced three throttled
ranges, preserved for retry. A local file with 82 verified identities and sparse
checkpoints occupied 167,936 bytes after close. This small sample includes
schema overhead and cannot predict a per-identity storage cost reliably.

Through block 69,438,658 the five-block limit implies at least 9,968,007 log
requests and 29,904,021 total requests before metadata, receipts and retries.
At 1,000 blocks the corresponding lower bounds are 49,841 and 149,523.
The RPC supplied no billing information. Monetary cost and full enumeration
remain unverified.

## Indexed load requests

When the index is enabled, version 2 of `POST /api/v1/load` uses it for
Clanker and mixed picker queries. Trending retains provider rank and its
stock rotation. Discover retains its Fusion feed. Bootstrap and hydration
serve three 50-row pages for Discover and one for each picker tab. A
continuation can request up to three pages.

Source-chain inventory queries use descending block, transaction index
and log index, then ascending address. The backend derives the intervening
Clanker offsets from local positions and fetches the requested window from
SQLite. Deep offsets and short substring queries can require a database scan.
The indexed demo instead materializes the verified subset described below.
Provider rows supply observations. An indexed token with unreadable labels
displays its address and missing observations remain unavailable.

The server retains up to 32 snapshots for five minutes. Each pins its source
membership and database revision. A per-snapshot HMAC authenticates the
last rank in that order. This binds forward and backward cursors to the
query, chain, deployment and execution context. New launches affect a fresh
query or refresh. A check reports a replacement when the index revision
changes. After expiry, eviction, restart or a rewind, a stale cursor returns
HTTP 409. Refresh uses the first surviving address in the client's ordered
anchor list to locate a page.

Incomplete coverage returns an unknown total. The final available page
reports exhaustion, with Clanker enumeration marked partial and refresh
marked refreshing. Clients can refresh later using their visible anchors.
If storage fails during continuation, the client can retry the same cursor
after HTTP 503. A new mixed query can still display healthy sources when
the index cannot open a revision.

The [pagination regression suite](../../tests/unit/catalog/indexed-pages.test.mts)
loads 100,000 synthetic launches into in-memory SQLite. In one local run an
empty provider query took 10.4 ms and the indexed first page took 16.1 ms.
The JavaScript heap reading rose by 4.6 MB during that indexed request.
This single sample includes response validation, excludes database setup
and does not measure retained memory, SQLite native allocations or live
provider latency.

## Discovery order on the indexed demo

The execution context reports the pinned Base block. Its instance ID also
includes the local deployment hash so a replacement deployment invalidates
previous snapshots. The API gives exact-address searches up to five seconds
for new receipt evidence. A slower verification can finish in the background.

The route worker waits two seconds between background probes. Exact
lookups, provider hints and search matches can move a launch up the queue.
A search can wait up to three seconds for up to three foreground probes.
Slower probes finish in the background. Pending results are omitted, so
an empty partial response can acquire matches on refresh.

The fork picker joins fresh successes to compatible indexed launches before
sorting, counting or paging. This includes Trending, approved deployment
identities, address lookup and the provider rollback picker. The raw SQLite
launch history remains available even for ineligible tokens. The launch
must pair directly with canonical Base USDC or WETH. Each pool needs a valid
price and active liquidity. Both quote directions use the same token amount
worth 1 USDC at spot, with a maximum 10% vault fee and 1% slippage allowance.
The buy must fit 5 USDC and the sale must yield positive net USDC. This
places no additional ceiling on round-trip loss. Selection uses the
[local registration policy](CLANKER-VAULT-EXECUTION.md#on-demand-registration).
Review still simulates the actual basket quantities before signing.

When a search has several unchecked matches, the worker reads registration
events from the local executor for those addresses through the pinned head.
Registered matches get priority in the three foreground probes, even when
newer tokens share a ticker. Every match still needs a fresh successful
route check. If the log read fails, ordinary probe order applies.

Each success of an unapproved launch expires after two minutes or a head change.
A trade requeues prior matches while preserving scan progress.

[Approved launches](../../backend/src/catalog/trading-routes/approvedRoutes.ts) are checked before the
rest of the inventory. A pass lasts until a newer check fails, across new blocks and time. An RPC
failure is not a failed check. After a head change approved launches are rechecked, longest wait first,
on every other turn. Passes are stored per vault deployment in the `routePasses` table of the per-pin
file. At startup they count only if the newest one's block is still on the chain, which also covers
the older ones. A pass from an earlier block can list a launch but never trade it: route registration
probes the current block, and review simulates the actual quantities.

A stale continuation returns 409 so clients can refresh around a surviving anchor. A rewind also
invalidates older launch revisions. Unified picker totals stay unknown while
probe coverage is partial, even when launch history is complete. The health
endpoint reports successful checks and the last checked block separately
from historical covered ranges, the oldest gap, failures and retry times.
A zero head lag can coexist with missing history.

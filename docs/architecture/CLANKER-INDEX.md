# Base launch evidence

The backend enables the local catalog with `CLANKER_INDEX_FILE` and
`CLANKER_BASE_RPC_URL`. Use a persistent writable directory for the SQLite file
and its WAL and SHM companions. Use a Base RPC independent of the execution
fork. The worker checks chain 8453 before each head refresh. The index preserves
launch evidence even when a token is unavailable for execution on the fork.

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
the segment beginning at 19,598,626 separately from the most recent covered block,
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

Clanker orders launches by descending block, transaction index and log index,
then ascending address. Independently approved deployment identities can
supplement a backfill. The provider ranking supplies market observations.
Exact lookup can return an unverified provider candidate while the worker
checks its receipt. An indexed token with unreadable labels displays its
address and missing observations remain unavailable.

All rotates through Fusion, Clanker and Stocks. A shared address occupies one
slot, owned first by Fusion, then Stocks, then Clanker. The row keeps its
source badges. Each snapshot retains the local rows, their positions and
provider observations. The backend derives the intervening Clanker offsets
from these positions and fetches only the requested window from SQLite.
Queries using explicit name or newest sorting count the indexed rows before
each local entry. Deep offsets and short substring queries can still require
a database scan.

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

The route worker probes one launch at a time, waiting two seconds between
checks. It prioritizes exact lookups and visible rows. The default picker
places recently successful Clanker candidates first within their source,
then launches through the Base fork block, then later launches. Explicit
sorts and Trending keep their own ordering. Each snapshot freezes these ranks.
The health endpoint reports the candidate count and execution block separately
from Base history coverage. These read-only checks never register a route.
The local verifier can send a separate registration transaction on selection.
Review still simulates the precise basket before the wallet signs.

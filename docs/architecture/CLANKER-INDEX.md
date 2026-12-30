# Base launch evidence

Fusion serves tradable Clankers from PostgreSQL. The [private indexer](INDEXER-RUNTIME.md) authenticates Base 8453 launch events and local 31337 execution history independently. Neither stock listings nor existing vault positions add tokens to the launch window.

## Factory reconciliations

The [factory metadata](https://www.clanker.world/api/metadata/factories) identifies
eight Base entries. [Versioned events](../../packages/indexer/src/base/events.ts)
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

## Index start block

On a fork, enable the source with `CLANKER_INDEX_ENABLED=1` in Ponder. Use a separate `PONDER_BASE_RPC_URL`, the same fork pin as the reader and `CLANKER_BACKFILL_HOURS` between 1 and 168. The default is one hour. The [window resolver](../../packages/indexer/src/base/window.ts) verifies chain, height and hash, then searches for the first timestamp strictly newer than the cutoff. The pin is inclusive. At the reference pin 73,277,761, the eligible interval starts at block 73,259,762.

Intersect each factory lifetime with that interval. The local stream always starts from its own deployment evidence. A changed pin or window needs a new generation. Once the bounded stream reaches the pin, local blocks and catalog requests do not restart it.

## Canonical coverage

The [publication views](../../packages/indexer/db/canonical-launches.sql) expose the verified prefix for a single scope and generation. A checkpoint gap, mismatched anchor or missing factory coverage withholds evidence. Optional token labels and pool metadata may be absent. Exact lookup on a miss performs no additional discovery. A retained launch event alone cannot establish purchase eligibility.

## Route checks and registration

The [route worker](../../backend/src/indexing/routes/jobs.ts) resolves each valid structural key once. The [reader](../../packages/indexer/reader/route-worker.ts) collects missing facts and checks the saved path at the verified execution head. The [tradable view](../../packages/indexer/db/canonical-routes.sql) requires current evidence for both trade directions and a matching registration or a verified simulation with the local verifier. Registration alone cannot establish liquidity. Expiry, a changed deployment or an orphaned observation invalidates the affected evidence.

A read-only route check may return `registration_required`. Only explicit selection sends an authenticated registration request. Fusion verifies the token and its current evidence before contacting the private launcher. Draft restoration, background work and retries remain read-only. See [restricted fork operations](INDEXER-RUNTIME.md#restricted-fork-operations).

## Trending discovery

On non-fixture forks the [reader](../../packages/indexer/reader/trending.ts) requests
[Clanker's public Trending list](https://docs.clanker.world/api-reference/public)
once per minute. The [adapter](../../backend/src/catalog/clankerTrending.ts)
matches ranked pool IDs to Base token records, verifies their chain and base token
addresses, and keeps the first occurrence of each contract. It stores only the
ordered addresses, names and symbols in `chain_ops.clanker_trending` for the
active scope and generation. Network errors and invalid responses leave the last
successful sample in place. New Trending requests ignore samples older than five minutes.

When a Base record has a transaction hash, the reader uses it to locate a
[launch receipt](../../packages/indexer/reader/historical-launch.ts) through
the authenticated local fork. The reader verifies the fork identity and pin,
the receipt status, the canonical block and transaction position, and a unique
matching event from a known factory. A missing or invalid hint leaves ranking
available for independently indexed tokens.

Migration 008 stores verified launches separately in `chain_ops.historical_launch`.
The publication joins only pre-window evidence for the same scope, generation,
pin and factory deployment. These rows enter the usual route jobs and remain
available after the ranking expires. They never extend the contiguous range.
The registration signer independently checks the original launch receipt and
pin twice before submission, regardless of launch age.

V5 events omit token names and symbols. The reader queries each ERC-20 label
at the same canonical execution head on the pinned fork. A pruned node can
serve that state even when launch-time state is unavailable. Migration 010
allows the reader to fill missing labels for a matching event on later polls.
Malformed or unavailable labels fall back to the contract address.

Migration 011 records the USDC spot price alongside each successful route
check. The reader combines pool ratios before rounding and applies the token
and USDC decimal scales. The picker shows this value only at the verified
block while the check is valid. Execution previews use separate quotes that
account for fees, trade size and slippage. An older check without a price
shows an unavailable value until the next verification.

Both picker load versions intersect the ranking with currently tradable Clankers
before alternating them with stocks. Unranked eligible launches follow in newest-first
order. Provider records alone never add an asset to the picker. The Clanker tab, ordinary lookup, registration
and transaction review still require independent indexed evidence.

## Indexed load requests

Both load versions, search, exact lookup, hydration and trending filter membership before counting or paging. Missing provider ranking data leaves newest eligible launches first. Incomplete coverage has unknown totals. A continuation must still match the execution head and current eligibility. Expired or replaced evidence can return `409 STALE_CURSOR`.

Stocks are independently listed. Unsupported rows stay visible and disabled. A missing Clanker route cannot hide an independently listed stock or remove a held asset from portfolio accounting.

Run `npm run test:indexer:launches` for [boundary and replay fixtures](../../tests/integration/indexer-launches.test.mts) and [catalog regressions](../../tests/integration/indexed-assets.test.mts), including the full stock baseline and the 100,000-launch query fixture. The large fixture measures query behavior only.

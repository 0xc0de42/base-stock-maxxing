# Base launch evidence

Fusion lists Clankers from PostgreSQL and marks which ones are tradable. [Listing and eligibility](#listing-and-eligibility) are separate decisions. The [private indexer](INDEXER-RUNTIME.md) authenticates Base 8453 launch events and local 31337 execution history independently. Neither stock listings nor existing vault positions add tokens to the launch window.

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

Only `fusion_app.ready_clanker` can give a picker row verified capabilities. A simulation is visible to the worker in `fusion_app.tradable_clanker` and its row stays unavailable. A registered path still needs a current positive purchase, sale and liquidity observation. Both asset classes floor the token quantity at 1 USDC of spot value once, after composing all raw-unit ratios. The [probe](../../packages/indexer/reader/probe.ts) does not impose an order minimum. The final funded review uses actual weights, fees, amount and slippage.

## Listing and eligibility

PostgreSQL is the only source of the Clanker list. A page request reads these relations in one transaction and calls no provider or node.

| Relation | Rows in the picker | Capability |
| --- | --- | --- |
| `fusion_app.ready_clanker` | Launches with current checks in both directions and a matching registration | Verified |
| `chain_v1.launch_metadata` | Every other indexed launch, including pending, failed, expired and unregistered routes | Unavailable |
| `chain_ops.clanker_trending` | Tokens in the current ranking without an indexed launch, including launches beyond the pin | Unavailable |

Only a verified Clanker row carries the registered V3 or V4 path in `capabilities.clankerRoute`. Migration 018 stores token decimals with each successful check. Complete records supply token name, symbol and precision to review. Older observations use the existing contract metadata read until refreshed.

An unavailable row carries `route-unavailable` and no path or launch hint. A reported market price can still be displayed. The picker disables selection and lets users remove an existing choice that lost eligibility. Operators can inspect registration and proof failures in `fusion_app.trending_disposition`.

A click on a verified row needs no user wallet, RPC discovery or registration request. At review the scoped client fetches the selected Clanker addresses together in one `lookup` request. Missing paths, a replaced fork or a mismatched quote block stop review. Pricing uses the registered path with fresh pool state. Code existence, account, network, amount, fees, slippage, purchase simulation and user approval checks still run. Saved drafts carry no executable path.

The clanker source reports complete enumeration once the launch window reaches the pin, even while checks are pending. `refresh` stays `refreshing` until every indexed launch has a conclusive check. An unreadable ranking makes enumeration partial. Missing or invalid launch coverage makes the source unavailable and also withholds ranked tokens.

## Local registration

Migration 013 adds an observation-only queue. The [worker](../../backend/src/indexing/routes/registration.ts) runs on policy 2, chain 31337, for `dev` and `stage` only. Staging requires its own operator budget for the exact deployment. No budget is created by migration or deployment. Every ten seconds Fusion renews the verifier lease independently of route reconciliation. The worker admits fresh ranked simulations and explicit operator requests. An unranked registration remains eligible as long as its checks pass. Browsing, lookup, selection and restored drafts never request registration.

The staging signer runs inside the Anvil container. When upgrading from a launcher that only reports a nonce for `dev`, finish the application release and demo batch, then use the [Anvil version restart](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart) to load the matching application image with the pinned binary. The restart preserves the fork and creates a new index generation. Confirm fresh nonce evidence for that generation in `fusion_app.verifier_readiness` before authorizing a batch. A normal application release leaves the running launcher unchanged.

Inspect the current sample and proposed work as an operator with database access. A missing control row or a zero budget disables submissions. The runtime database role cannot authorize a batch or create an operator request.

```sql
SELECT rank,token,symbol,disposition,reason FROM fusion_app.trending_disposition ORDER BY rank;
SELECT token,origin,route_digest,state,reserved_nonce,attempt_deadline FROM fusion_app.registration_queue;
```

After comparing the proposals with launch and route evidence, a fork operator can authorize one submission for the current deployment. Run this only after seed activity finishes. Incrementing the batch starts a new budget. Restarting Fusion preserves the current one.

```sql
INSERT INTO fusion_app.registration_control AS b
SELECT scope_id,generation_id,instance_id,deployment_hash,executor,policy_version,1,1
FROM fusion_app.route_execution WHERE profile='dev' AND chain_id=31337 AND policy_version=2 AND instance_id=:'instance'
ON CONFLICT (scope_id,generation_id,instance_id,deployment_hash,executor,policy_version)
DO UPDATE SET batch=b.batch+1,max_submissions=1;
```

This example targets a development instance named by the psql variable `instance`. For an approved staging batch, use its instance ID and the `stage` profile. The submission limit is per batch and can range from zero to 100. Each successful registration changes the head and requires fresh observations before selection.

For an explicit off-ranking request use the independently reviewed token and digest as psql variables. This authorizes the specific path only within the same limited batch.

```sql
INSERT INTO fusion_app.registration_request
SELECT scope_id,generation_id,instance_id,deployment_hash,executor,policy_version,token,route_digest
FROM fusion_app.checked_route
WHERE fork->>'profile'='dev' AND instance_id=:'instance' AND policy_version=2 AND passing AND registration_id IS NULL
AND token=:'token' AND route_digest=:'digest' ON CONFLICT DO NOTHING;
```

To stop new submissions run `UPDATE fusion_app.registration_control SET max_submissions=0` in the isolated local database. The worker checks the current source, head, budget and outstanding reviews immediately before handing an intent to the private launcher. A unique index permits one outstanding submission per instance. An expired reservation can return to the queue after [launcher reconciliation](INDEXER-RUNTIME.md#restart-after-an-uncertain-registration) proves that the signer nonce remains unused. Confirmed work leaves the fence after the new indexed head has matching registered evidence in both directions.

## Trending discovery

On non-fixture forks the [reader](../../packages/indexer/reader/trending.ts) requests
[Clanker's public Trending list](https://docs.clanker.world/api-reference/public)
once per minute. The [adapter](../../backend/src/catalog/clankerTrending.ts)
matches ranked pool IDs to Base token records, verifies their chain and base token
addresses, and keeps the first occurrence of each contract. It stores the
ordered addresses, names, symbols and available display observations in
`chain_ops.clanker_trending` for the
active scope and generation. Network errors and invalid responses leave the last
successful sample in place. New requests ignore samples older than five minutes, so tokens
known only from the ranking leave the list until the next successful sample.

When a Base record has a transaction hash, the reader uses it to locate a
[launch receipt](../../packages/indexer/reader/historical-launch.ts) through
the authenticated local fork. The reader verifies the fork identity and pin,
the receipt status, the canonical block and transaction position, and a unique
matching event from a known factory. A missing or invalid hint leaves ranking
available for independently indexed tokens.

`chain_ops.trending_proof` records the latest outcome by pin and token,
including missing hints, invalid receipts and unsupported factories. Migration
014 adds `POST_PIN_HINT` for missing receipts when the feed date exceeds the
verified pin timestamp. Only an actual receipt above the pin yields `POST_PIN`.
Neither outcome makes a token selectable. The reader retries temporary failures twice
within a poll and revisits missing proofs on subsequent polls.

On the 30 December 2026 sample at Base block 77,231,149,
[CLONK](https://basescan.org/tx/0x0b91d5f6981af47d008c79b954a09e397aa15fb58efcf4545f1c857515f1ee4b)
launched at block 77,244,693, beyond the fork.
[JAIL](https://basescan.org/tx/0x575dd54a51e7d1bf293ef4c54d3ef2ee6c417af5e26675b55a73e8c76f7012e7)
had no supported factory event at block 75,519,927. RATTLE used an unsupported
currency and REGENT used an unsupported hook. REALCHECK had rotated out of the
sample, so its original address remains unknown. All five Base matches in
[Clanker search](https://www.clanker.world/api/tokens?q=REALCHECK) had successful
launch receipts after the pin. The blocks below identify each matching receipt.

| Base token | Launch block |
| --- | --- |
| `0xcCdca7D8E120dd696EF4E65588a39D0Fa4E5ccCC` | [77,249,379](https://basescan.org/tx/0x240a1bddfcda4876f45a5a9582d5ad470c1306b1889e7ccab0fc8dcad357bd9f) |
| `0x9b13EEd061f1FA2b0D56567A32016C9Ae8f1CCcc` | [77,251,124](https://basescan.org/tx/0xd8f6b9b603abcedfd19937291ccc55f8d46d5321056c81f0d19081097532ec72) |
| `0xedeD49b3D1A2Ca002947571D6Bb8881b79EbCcCc` | [77,251,677](https://basescan.org/tx/0xe74f2505bebd4a5a84ff8648e1fd5eb1446e70cb406025ee71a2399af40fcf7a) |
| `0x27E57C92DE3Adf511d69fAdB2c0475d6fe93cCCC` | [77,254,212](https://basescan.org/tx/0xc1cc788248ba7b2a7f143c5bbee11b3d2dcd239ff562b7fce6617c8ecccb60c5) |
| `0x555D448906519BbA469b03fD6C275f1aB75DcCCC` | [77,257,199](https://basescan.org/tx/0xda420264be86f8bf7e53248538f0e99fcb802eec720bcb18f6f20cc2f1bfb8f7) |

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

Trending starts with the full provider ranking in order. After those rows, stocks alternate with the remaining launches, verified first and newest first within each group. The Clanker tab keeps launch order. The reader and resolution worker prioritize current ranks while preserving active review priority and checks for registered assets. A token appears
once. A stock that is also ranked takes its Clanker place and keeps its own checks.
The feed's name and symbol label only tokens without an indexed launch.
Provider records never grant eligibility, registration or a transaction. When present, the provider's USD price, price changes, volume and reported market cap describe the same pool. A checked USDC spot remains a separate observation. Images and administrator addresses are optional. Missing values stay unavailable.

## Indexed load requests

Both load versions, search, exact lookup, hydration and trending use the same listing before counting or paging. Missing provider ranking data leaves verified launches first. An incomplete launch window has unknown totals. A continuation must still match the execution head and the set of verified launches. Expired or replaced evidence can return `409 STALE_CURSOR`. The active picker polls every ten seconds. A new order refreshes automatically at the top. Further down, the picker retains the leading row and offers an update. Replaying a continuation checks the verified rows and coverage without transferring all pending launch metadata again. Exact lookups filter by address in PostgreSQL.

The standalone `GET /api/v1/assets` has no capability field. It returns verified rows only and reports partial coverage while checks are pending.

Stocks are independently filtered before merging. A stock failure leaves a verified Clanker identity intact. Portfolio accounting reads holdings independently of new-purchase eligibility.

Run `npm run test:indexer:launches` for [boundary and replay fixtures](../../tests/integration/indexer-launches.test.mts) and [catalog regressions](../../tests/integration/indexed-assets.test.mts), including the full stock baseline and the 100,000-launch query fixture. The large fixture measures query behavior only.

### Local paging measurements

The January 2, 2027 PostgreSQL integration run used the name-sorted Clanker fixture, with a small set of registered, currently checked routes and a much larger unverified tail. The first request built the ordered snapshot. The continuation rechecked eligibility and read three more pages.

| Indexed launches | First 50 rows | Next 150 rows |
| ---: | ---: | ---: |
| 5,000 | 408 ms | 142 ms |
| 100,000 | 6,024 ms | 1,648 ms |

These timings come from one local run. The initial sort still reads the full listing. AWS performance and a catalog with 100,000 active routes remain unmeasured.

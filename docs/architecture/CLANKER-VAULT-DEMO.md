# Clanker Vault local demo

## Indexed local deployment

The root demo uses the [fork runtime](FORK-RUNTIME.md). The active version 5
manifest, funding report and chain journals belong to an isolated Compose
project. The launcher verifies the fork pin, deployment block, factory, executor,
implementation, settlement token and preview contract. It supplies a sanitized
binding to Ponder, the reader and the API. The frontend checks the service's
public runtime before enabling wallet actions.

The indexed manifest can carry an older deposit registry and up to six
previous v5 factories. Each portfolio belongs to its recorded factory.
New creations use the active v5 factory. Keep the original deployment,
receipts and accounting when restoring a fork. An existing constituent
can remain redeemable without qualifying for new catalog searches.

For a pre-indexer project, follow the [isolated import instructions](FORK-RUNTIME.md#importing-a-legacy-indexed-demo).
Never replace a manifest or create a fresh deployment over an operator's fork.

## Repeatable indexed preset

Start with [the funded demo setup](../DEMO.md). The default project is
`fusion-demo-indexed`. Choose a unique `FUSION_PRESET_PROJECT` before
starting. The app uses `http://127.0.0.1:3000` by default. Set
`DEMO_APP_PORT` together with `FUSION_IDENTITY_ORIGIN` for another port.
The wallet always uses `http://127.0.0.1:8546` on chain 31337. Release
this port before running a second project. The launcher checks the
[Base Anvil binary](#expanded-local-fork), builds the image, runs the
database and deployment jobs, then starts the indexed services.

Account 16 supplies the verifier address in the executor constructor.
The stock showcase needs no verifier signature or Clanker registration.
The [local registration queue](CLANKER-INDEX.md#local-registration) starts in observation mode. Enable a bounded batch after seeding.
The [catalog rules](CLANKER-INDEX.md) require covered launch and executable
route evidence. A complete window may contain zero qualifying launches.

### Fusion Curated

The indexed vault preset defaults to 96 original portfolios followed by 17
curated slots (16 standalone and one parent). The surviving recipe IDs are
1–5, 7, 8, 11–16, 19, 23, 24 and 26. Release serials preserve the original
36-slot reservation, leaving gaps where recipes were retired. Existing user creations
are separate. Fresh starts use the collection unless `DEMO_CURATED=0`.
The value affects fresh creation only. To inspect or expand a running
preset without replacing its fork use the following commands from the
repository root.

| Command | Effect |
|---|---|
| `npm run demo:preset -- curated-plan` | Read-only roster, dependencies, wallet budgets and deployed image checks. |
| `npm run demo:preset -- curated-add` | Check the original cohort and add missing recipes and scheduled trades. Only use on a deployment serving this build's artwork and ordered simulator. |
| `npm run demo:preset -- curated-verify` | Check the original cohort, canonical transactions, creator identities, backing and sale evidence. An incomplete collection exits unsuccessfully. |
| `npm run demo:preset -- resume` | Rebuild and restore the saved deployment. Verify an existing collection without launching or replenishing it. |

Use resume to load this revision on a saved deployment before expanding it.
A fresh start rotates the existing state. The curated runner is bundled
from the checkout and mounted read-only into the populate service. An
unavailable simulator or missing artwork prevents expansion writes.
The stock cohort validates the stock mappings, budgets and purchases before
recording completed positions.

The display name starts with `FC @handle · ` and the stored ticker with
`FC`. Search for `FC @`, a creator handle or a ticker such as `FCMAG7`.
Ticker text alone does not identify an authorized child. Parent recipes
resolve addresses from confirmed child launches and deposits. The
four external wallets and accounts 13 and 14 are excluded from automated
activity. Accounts 4–11 own the eight fictional creator profiles. Accounts
12, 17 and 18 make purchases, with repeat purchases, additional holders
and a subset of partial and final exits. The initial launch has a 5 USDC
cap and 1% slippage. Each remaining primary purchase gets a simulated sale.

The deployment, baseline creators and recipe inputs are recorded in
`/demo/curated/v1/context.json`. Curated evidence lives in
`/demo/curated/v1/run.json`, with a separate
`/demo/curated-required.json` marker and `/demo/curated/v1/report.json`.
The files rotate with the fork. The original population journal and its
96-image digest remain independent. A partial run preserves confirmed
receipts. Resolve outstanding operations against sender, nonce, canonical
block and transaction data before retrying. Never delete a claim or reset
a nonce to force progress. A conflicting identity, missing
proof or changed deployment requires recovery of the matching checkpoint.
A runner.lock left by a forced stop is recovered by the next run. If that run
refuses it, see [the lock rules](FORK-RUNTIME.md#stopping-a-run-and-its-locks).
After restoring access, use curated-add on that same deployment to finish.
A journal ahead of the saved chain requires restoring the matching fork and
journal together. Existing `indexed-showcase-v2` checkpoints retain their
original signed plans. A completed historical collection is verified against
its stored recipe definitions, receipts and registration evidence. Unfinished
or mismatched historical collections require their matching revision for
recovery. The new runner never replaces their ingredients or repeats a
registration.

### Starting and restoring snapshots

`npm run demo:preset`, `npm run demo:preset -- start` and
`npm run demo:preset -- restart` run the full Docker Compose workflow. Set
`FORK_MODE` in .env or export it in the shell, which takes precedence.

| Mode | Startup |
| --- | --- |
| `fresh` (default) | Resolve Base’s finalized block, verify its hash by number and check USDC state before stopping the running stack. Save the previous chain and create a new deployment. |
| `resume` | Require an existing saved deployment and use its original pin, accounts, journal and balances. An empty volume is an error. |

Use `npm run demo:preset -- resume` for a one-off resume. Allow outstanding
wallet operations to settle before intentionally replacing a chain. A fresh
deployment has a separate transaction history. Reload the application before
reviewing new transactions. The selected block stays fixed for the run.
Finality can lag the live token catalog, and repeated fresh starts can select
the same block until finality advances.

To replay an archived Base snapshot on a clean deployment, save the original
`/demo/fork.json` outside the volume. Run the candidate revision with a new
project name and a free wallet port. For example, from the repository root run

```sh
(
  export FUSION_PRESET_PROJECT=fusion-demo-indexed-replay
  export DEMO_APP_PORT=3100 FUSION_IDENTITY_ORIGIN=http://127.0.0.1:3100
  FORK_MODE=fresh FUSION_REPLAY_FORK_FILE=/path/to/archived/fork.json npm run demo:preset &&
    npm run demo:preset -- verify &&
    npm run demo:preset -- resume
)
```

Only fresh starts read `FUSION_REPLAY_FORK_FILE` from the shell. The file must
contain Base chain ID 8453, a positive integer `blockNumber` and its lowercase
32-byte `blockHash` in the original pin format. Before stopping services, the
launcher checks finality, the canonical header and historical USDC state at
that number. A failed check aborts replay. The new deployment and population
create their own local history. Compare the new `/demo/fork.json` with the
archive and record the new manifest and local head separately. Resume and
restore always use the saved volume pin.

The launcher stops web services, Ponder and the reader, then Anvil and PostgreSQL.
It moves the previous contents of the state volume into
`/demo/checkpoints/<id>` and prints the recovery command. Use
`npm run demo:preset -- restore <id>` with the original project and scenario
settings to switch back. This verifies a staged copy, archives the current state and activates the
copy. The sealed source checkpoint stays available for another restore. The identity and database volumes remain in place.
Each Anvil boot activates a new physical index generation after verification.
Backups remain on disk in the same volume and can be large. Keep an independent
backup of important volumes. Never commit or share the funding files.

The fork launcher requires the verified Base number and hash in `/demo/fork.json`.
A missing pin prevents resume. Container restarts, crash recovery and the
internal checkpoint restart reuse this pin. A bare `docker compose restart`
cannot run the launcher’s preflight, archive and one-shot jobs. Use the preset
command to refresh. Concurrent launches from this checkout share a per-project
lock. After a forced interruption, check for running jobs before removing
a stale `.demo-local/<project>.lock` directory.

Before starting Anvil, the runtime checks Base chain 8453, the pinned block
hash, USDC bytecode and a historical `decimals()` call returning 6. A provider
that serves headers alone fails this check. Anvil uses a 4.5-second upstream
timeout, four retries and a one-second initial retry backoff for fork reads.
The preset gives Anvil 64 Tokio workers to leave room for mining and receipt
lookups while the catalog reads historical state. A single
simulation may need multiple reads. The [app RPC deadline](CATALOG-SERVER.md#read-only-post-apirpc)
applies to the whole upstream request.

Large saved forks can take minutes to load. The preset gives Anvil a 9-minute
healthcheck start period. Each Compose startup step waits up to 900 seconds
for readiness.
These limits exclude the build and population jobs. A healthy node can proceed
immediately.

The indexed preset puts a bounded HTTP queue in front of Base Anvil.
The wallet listener binds only its dedicated interface. Docker publishes it
on host loopback. The queue on 8545 and raw Anvil on 18567 stay inside
the private network namespace.

Set DEMO_RPC_READ_CONCURRENCY explicitly from 1 through 16. Only requests
composed entirely of known reads with an explicit block number, hash or
closed log range can overlap. Writes, mixed batches, mutable block tags,
unknown methods and mining commands are ordered barriers. A slow upload
keeps its position. Each POST is forwarded intact at most once.

Staging allows two concurrent pinned reads at the node. The population job
keeps a width of one. For a pinned wallet read the first read-only fork proof
can overlap a private pinned read. The second proof still runs at dispatch.
Only a private runtime response reporting `INDEXING` permits a read to wait
outside the queue before admission. A submission, invalid binding or failed
proof never enters this retry path. Wallet failure logs include the method,
phase, queue wait, elapsed time and a fixed reason code. They omit arguments
and signed payloads.

DEMO_RPC_POST_WRITE_DELAY_MS is required from 0 through 10000. Zero removes
the fixed pause after forwarding a transaction. The demo still tracks the
submitted hash, checks the mined receipt and verifies canonical blocks. A
batch containing submissions incurs one hold. Use 1 reader and 400 ms to
reproduce the previous queue policy. Do not retry a transaction after a
timeout without reconciling its hash and nonce.

The queue accepts 128 waiting requests of at most 1 MiB each. Upload and
queue time together are capped at 30 seconds and forwarding at 60 seconds.
Cold fork reads can still exceed the app deadline. The public /api/rpc
route remains read-only. Use the wallet endpoint only with the local demo.
Queued mode is required.

A new fork funds the 20 public demo accounts before deploying the indexed
`LocalClankerVaultFactory` and its local preview. A fresh run issues version 5 vaults. Account 2 launches the original 96 portfolios with bundled
artwork using the UI client's fixed 5 USDC
first purchase and 1% slippage. Account 3 buys shares of each for a budget
of 1–5 USDC. This preset uses actual local mint and deposit transactions.
On the first start, wait for the preset-ready message before using the
app. The launcher stops and restores the new fork once after population to
save and verify a complete checkpoint. The indexed preset uses separate configured
population and serving intervals and writes the final state on graceful shutdown.
To save later trades, stop with `npm run demo:preset -- stop` and wait for Anvil to exit.
A crash or forced stop can lose transactions since the last checkpoint.
Launch and route coverage are reported separately from local vault history.

The `indexed-showcase-v3` scenario reserves the first three slots. The
other 93 rotate through the stock catalog. Bootstrap validates AAPLc
and MSFTc at the pin before funding the preset.

| Symbol | Search name | Launch target by value |
| --- | --- | --- |
| D0001 | Chipmakers | 60% NVDAc, 40% AMDc |
| D0002 | Big Tech | 70% AAPLc, 30% MSFTc |
| D0003 | Tech Basket of Baskets | 50% D0001, 50% D0002 |

The smoke workflow verifies both purchases before creating the parent.
Fast population verifies both child creations and their initial share mints
before creating the parent. Secondary purchases follow the creation stage. The parent targets 30% NVDAc,
20% AMDc, 35% AAPLc and 15% MSFTc before costs and retained cash.
`/demo/population/run.json` records the scenario and fee settings.
Each symbol journal stores the review block and exact price ratios for
checking receipt quantities. For these three examples, `launchExposure`
records post-trade spot values in micro-USDC and weights in parts per
million, including each vault's proportional retained cash. Per-position
rounding can leave the sum just below one million.

Preserve the stock-only checkpoint with its matching revision. Use the
recorded snapshot replay procedure for a
fresh scenario. A mismatched journal fails before population can send a
transaction. If an RPC call fails after submission, retain all journal
files and reconcile the transaction hash and canonical receipt before
retrying. Resume can recover a mined hash. It stops on an unresolved
creation or deposit to avoid signing twice. Restore a matching checkpoint
if the chain and journal disagree.

Fresh presets fund each of the four additional user addresses to at least
1,000,000 USDC, 1,000,000 USDT, 100 ETH and 10 WETH on the local fork.
Bootstrap mints only the USDC shortfall under a temporary allowance,
then removes the minter. The local L2 bridge mints only the USDT shortfall.
Account 19 supplies WETH. Existing balances above the targets are preserved.
Public demo accounts keep their original initial allocation. Resume never
repeats the grants or replaces amounts spent on trades.

Resume validates the fork,
deployment, accounts and funding before starting the app. Completed seed
receipts are replayed from the journal without minting or refilling wallets.
On a previously upgraded fork the active manifest must name the original
deposit factory. The existing seed cohort remains in that factory, while
additional user launches stay visible. Verification checks mint events,
receipts, supply, artwork, and the shared wallet and app head. It records
current balances in `/demo/balances-current.json` and reports USDC, USDT, ETH,
WETH and first-purchase readiness for each configured additional wallet.

The launcher recreates the stopped node with the rebuilt image and current
upstream settings. The post-seeding check recreates the node and its dependent
services with the serving save interval. See [fork replacement](SOURCE-REFRESH.md#fork-replacement) for
how catalog readers handle a changed deployment.

If the provider hits a quota, restore archive access before retrying.
A pending bootstrap marker, missing chain state, mismatched scenario or
unconfirmed transaction requires inspection. Preserve the state, metadata, operations
and PostgreSQL volumes together with the local credential file. Never remove a marker or reuse the project
for a different fork to force a restart. Avoid `anvil_reset`, volume deletion
(`docker compose down -v`) and clearing wallet or browser journals.
`npm run demo:preset -- stop` retains the selected project's volumes.

## Isolated launch checks

Use `npm run demo:smoke` with the [separate smoke project](FORK-RUNTIME.md#performance-checks)
for the three end-to-end portfolio cases. The optional `sh docker/smoke.sh`
uses its own disposable project, checks the four funded assets and uploaded
identity across a second restart, then removes that test project's volumes.
Both require an archive provider for the fork.

Use [the browser checks](PRESET-BROWSER.md) on a separate funded copy. The
restricted listener accepts validated reads and signed transactions.
Tests requiring privileged node methods or fixed-route markets need their
own private fixtures. Never redirect host port 8546 to Anvil or the queue.

## Expanded local fork

Use a separate Compose project and data volume for the Base-compatible
node. Keep the original volume intact. The launcher fetches the following Linux amd64 Base Anvil binary only if
missing. It verifies both the downloaded archive and the executable.
The Compose launcher mounts the executable read-only and enables `--base`.

```sh
mkdir -p .demo-local/base-foundry
(
  cd .demo-local/base-foundry
  curl -fsSL https://github.com/base/base-anvil/releases/download/v1.5.1/foundry_v1.5.1_linux_amd64.tar.gz -o foundry.tar.gz
  echo '9fc087a687e48ec626bcac9d86e67737f7cf095d11bd2033227fe4ccbdcb14ff  foundry.tar.gz' | sha256sum -c -
  tar xzf foundry.tar.gz anvil
)
```

Older Anvil snapshots can require format conversion on the copy. Preserve
account state, historical states, blocks, receipts and logs. Verify the
previous head hash and portfolio counts before using a converted copy.

### Fixed-route deployments

The original fixed-route demo at Base block 68,001,374 configured USOV and
seeded two USOV/USDC vaults plus a parent holding both. The separate
`--base-markets` fixture is for historical fixed-route tests only.
The current root deployment uses `--indexed-markets`. Do not run either
deployment tool over an existing manifest to repair a journal.

## Using the demo

Open Markets and search for Chipmakers, Big Tech or Tech Basket of Baskets.
Inspect each child before buying shares of the parent. On a fork with
missing valuation history, respect the partial result. A current quote
does not fill a missing historical observation.

Open `/launch` on the configured origin. Set a name, symbol and artwork.
Search for AAPLc in Stocks and optionally include a verified leaf share.
The initial purchase cap is 5 USDC including fees and the slippage allowance
is 1%. Unspent USDC returns to the wallet. Network gas is separate.
The Fee step shows the buy and sell rates, a 100 USDC example and the
split between basket accumulation and the creator. Review the actual
quote, wallet account, network and spend limit before signing.

The [partner integration specification](CLANKER-VAULT-PARTNERS.md) describes
the separate USDC receiver and what requires agreement with Clanker.

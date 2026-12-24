# Clanker Vault local demo

The original fixed-route Clanker Vault demo uses Base block 68,001,374.
The indexed preset below selects its own Base snapshot. Its deployment script verifies the fork identity and refuses to
overwrite a manifest. The initial fixed-route deployment configures USOV and seeds two
USOV/USDC vaults and a parent holding shares from both. Wallets settle buys and
sells in USDC. The expanded deployment uses a Base-compatible node for native cStocks.

The vault application uses a separate manifest in the demo volume. The
original application manifest, populated v2 vaults, funded accounts and Anvil
process can remain in place during an application refresh. Preserve the
original manifest so the deployment script can include the v2 registry.

The market list and Fusion picker read the active and earlier registries together. The backend
checks each factory at the same block before sorting, searching and paging
the combined rows. The active factory identifies the catalog scope. Each
portfolio's `extension.factory` identifies its owning registry. A failed
factory read marks the enumeration partial. New launches use the active v5 factory and can nest leaf vaults from that factory. Opening a
portfolio verifies its registration on chain and uses that factory's
transaction client. Older links with a factory constraint still check ownership.

## Indexed local deployment

Use the [funded demo accounts](../DEMO.md) on an isolated **Base Anvil**
copy of the seeded fork. The example below uses project `fusion-demo-indexed-copy`,
app port 13003 and RPC port 18548. The standard demo uses different ports.
Install the [Base binary](#expanded-local-fork) first. Run `npm run setup` on
the host and build the image from the same checkout. Keep the original chain,
metadata, manifests and transaction journals intact.

For a project with a copied, verified Base Anvil volume, set the app and RPC
ports to match the project. Use the same Compose options for every restart.
Include any existing project overrides before the three shown below.

```sh
export DEMO_APP_PORT=13003 DEMO_RPC_PORT=18548
export DEMO_VAULT_MANIFEST=/demo/indexed.json
indexed_demo_compose() {
  docker compose -p fusion-demo-indexed-copy -f compose.yaml \
    -f docker/demo-vault.compose.yaml -f docker/demo-base.compose.yaml \
    -f docker/demo-indexed.compose.yaml "$@"
}
docker build -f docker/Dockerfile -t fusion-demo:clanker-vault .
indexed_demo_compose up -d --no-build --wait anvil
```

For the **first deployment only**, verify the copied head hash and portfolio
counts against the original. Use the latest active manifest as input, including
its earlier registries. This example upgrades the expanded Base deployment.
For an initial upgrade from v2, use its `/demo/deployment.json` instead.
Account 0 needs at least 30 USDC. Account 15 deploys the preview contract and
approves it for 10 demo USDC. Account 16 verifies routes and needs local gas.

```sh
mkdir -p .demo-local/catalog
indexed_demo_compose cp anvil:/demo/base-markets.json .demo-local/catalog/previous.json
RPC_URL="http://127.0.0.1:$DEMO_RPC_PORT" \
  node --import ./scripts/register.mjs scripts/contracts/deploy-clanker-vault-local.cts \
  --indexed-markets --previous-manifest .demo-local/catalog/previous.json \
  --manifest .demo-local/catalog/indexed.json
indexed_demo_compose exec -T anvil test ! -e "$DEMO_VAULT_MANIFEST" && \
  indexed_demo_compose cp .demo-local/catalog/indexed.json "anvil:$DEMO_VAULT_MANIFEST"
```

`--indexed-markets` includes every reviewed stock pool that exists on the fork (38 at the pin), starts with no Clanker routes
and skips new demo seeds. The manifest carries the v2 registry and up to six
previous v5 factories. Keep the staged file for restarts. The indexed override
sets `CLANKER_INDEX_FILE=/var/lib/fusion/clanker.sqlite` on the separate
`demo-catalog` volume. The scanner uses the verified local `RPC_URL` and caps history at the Base pin.
`FUSION_LOCAL_ROUTE_REGISTRATION=1` enables
[verifier transactions](CLANKER-VAULT-EXECUTION.md#on-demand-registration)
on local chain 31337 only.

Start or refresh both application services without rerunning bootstrap or
population. Confirm the manifest reports `clanker-vault`, execution version 5,
route policy 1 and a preview address. Inspect `clankerIndex` in health for
[coverage and unresolved ranges](CLANKER-INDEX.md#canonical-coverage).

```sh
indexed_demo_compose up -d --no-deps --no-build --wait backend frontend
export FRONTEND_URL="http://127.0.0.1:$DEMO_APP_PORT"
export RPC_URL="http://127.0.0.1:$DEMO_RPC_PORT"
curl --fail "$FRONTEND_URL/api/config"
curl --fail "$FRONTEND_URL/api/v1/health"
```

For the local demo on ports 13000 and 18545, use those ports
only after the old project releases them. Preserve the latest chain state
and every owning registry during a rollback. Reverting the manifest alone
would hide new portfolios. Never restore an older snapshot over later trades.

## Repeatable indexed preset

Run `npm run demo:preset` after installing dependencies or `npm run setup -- --preset`
on a fresh checkout. The wrapper combines the vault, Base, indexed and preset
Compose overrides. It defaults to project `fusion-demo-indexed`, app port 3000 and
local RPC port 8545. Export `FUSION_PRESET_PROJECT`, `DEMO_APP_PORT` and
`DEMO_RPC_PORT` in the shell to override these defaults. The wrapper passes
the project name explicitly to Compose, overriding `COMPOSE_PROJECT_NAME`.
On the first start it fetches the Linux amd64 Base Anvil
release below if missing and verifies the archive and executable checksums.

### Fusion Curated

The indexed V6 preset defaults to 96 original portfolios followed by 36
curated slots (28 standalone and eight parents). Existing user creations
are separate. Fresh starts use the collection unless `DEMO_CURATED=0`.
The value affects fresh creation only. To inspect or expand a running
preset without replacing its fork use the following commands from the
repository root.

| Command | Effect |
|---|---|
| `npm run demo:preset -- curated-plan` | Read-only roster, registered route digests, dependencies, wallet budgets and deployed image checks. No approvals or route registration. |
| `npm run demo:preset -- curated-add` | Check the original cohort and add missing recipes and scheduled trades. Only use on a deployment serving this build's artwork and ordered simulator. |
| `npm run demo:preset -- curated-verify` | Check the original cohort, canonical transactions, creator identities, backing and sale evidence. An incomplete collection exits unsuccessfully. |
| `npm run demo:preset -- resume` | Rebuild and restore the saved deployment. Verify an existing collection without launching or replenishing it. |

Use resume to load this revision on a saved deployment before expanding it.
A fresh start rotates the existing state. The curated runner is bundled
from the checkout and mounted read-only into the populate service. An
unavailable simulator or missing artwork prevents expansion writes.
A preview of a registered token still needs a funded liquidity and sale
check. Only add invokes the registration service.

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
a nonce to force progress. A registration timeout requires checking the
verifier nonce and RouteRegistered event. A conflicting identity, missing
proof or changed deployment requires recovery of the matching checkpoint.
A runner.lock left by a forced stop is recovered by the next run. If that run
refuses it, see [the lock rules](FORK-RUNTIME.md#stopping-a-run-and-its-locks).
After restoring access, use curated-add on that same deployment to finish.
If the catalog fails before the verifier sends a request, the backend marks
the retry response with `submission: "not_attempted"`. The runner checks the
pending nonce before releasing the claim. A transport failure without this
evidence leaves the claim in place. Check the verifier, mempool and canonical
receipt before any operator recovery. A journal ahead of the saved chain
requires restoring the matching fork and journal together.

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
project name and unused ports. For example, from the repository root run

```sh
(
  export FUSION_PRESET_PROJECT=fusion-demo-indexed-replay
  export DEMO_APP_PORT=3100 DEMO_RPC_PORT=8645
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

The launcher stops web services, then Anvil so the node writes its checkpoint.
It moves the previous contents of the state volume into
`/demo/checkpoints/<id>` and prints the recovery command. Use
`npm run demo:preset -- restore <id>` with the original project and scenario
settings to switch back. This verifies a staged copy, archives the current state and activates the
copy. The sealed source checkpoint stays available for another restore. The shared artwork volume and canonical
Base index remain in place. Local factory checkpoints are revalidated on read.
Backups remain on disk in the same volume and can be large. Keep an independent
backup of important volumes. Never commit or share the funding files.

All services read the verified Base number and hash from `/demo/fork.json`.
The first resume of a pre-upgrade preset records the legacy block 68,001,374
and verifies it against the node. Container restarts, crash recovery and the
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
healthcheck start period and waits up to 720 seconds for node readiness on
each start. Backend and frontend have a separate 180-second wait together.
These limits exclude the build and population jobs. A healthy node can proceed
immediately.

The indexed preset puts a bounded HTTP queue in front of Base Anvil.
The host wallet port stays on loopback. In queued mode Anvil listens on
container loopback at ANVIL_INTERNAL_PORT, which must differ from DEMO_RPC_PORT.

Set DEMO_RPC_READ_CONCURRENCY explicitly from 1 through 16. Only requests
composed entirely of known reads with an explicit block number, hash or
closed log range can overlap. Writes, mixed batches, mutable block tags,
unknown methods and mining commands are ordered barriers. A slow upload
keeps its position. Each POST is forwarded intact at most once.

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
DEMO_SERIAL_RPC=0 selects the direct node in profiles that permit it.
The indexed preset forces queued mode.

A new fork funds the 20 public demo accounts before deploying the indexed
V6 strategy factory and its local preview. Resuming an existing V5 checkpoint preserves its V5 vaults. A fresh run issues new V6 vaults. Account 2 launches the original 96 portfolios with bundled
artwork using the UI client's fixed 5 USDC
first purchase and 1% slippage. Account 3 buys shares of each for a budget
of 1–5 USDC. This preset uses actual local mint and deposit transactions.
On the first start, wait for the preset-ready message before using the
app. The launcher stops and restores the new fork once after population to
save and verify a complete checkpoint. The indexed preset uses separate configured
population and serving intervals and writes the final state on graceful shutdown.
To save later trades, stop with `npm run demo:preset -- stop` and wait for Anvil to exit.
A crash or forced stop can lose transactions since the last checkpoint.
The Clanker index can continue filling while portfolios are visible.

The `indexed-showcase-v2` scenario reserves the first three slots. The
other 93 rotate through the stock catalog. Bootstrap registers the verified
direct AX1/USDC route on the new executor before backend startup. Skip
manual AX1 registration for this scenario.

| Symbol | Search name | Launch target by value |
| --- | --- | --- |
| D0001 | Chipmakers | 60% NVDAc, 40% AMDc |
| D0002 | Base and Big Tech | 70% AAPLc, 30% AX1 |
| D0003 | Tech Basket of Baskets | 50% D0001, 50% D0002 |

The smoke workflow verifies both purchases before creating the parent.
Fast population verifies both child creations and their initial share mints
before creating the parent. Secondary purchases follow the creation stage. The parent targets 30% NVDAc,
20% AMDc, 35% AAPLc and 15% AX1 before costs and retained cash.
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
upstream settings. The post-seeding checkpoint check restarts that same
container. See [fork replacement](SOURCE-REFRESH.md#fork-replacement) for
how catalog readers handle a changed deployment.

If the provider hits a quota, restore archive access before retrying.
A pending bootstrap marker, missing chain state, mismatched scenario or
unconfirmed transaction requires inspection. Preserve the state, metadata
and catalog volumes together. Never remove a marker or reuse the project
for a different fork to force a restart. Avoid `anvil_reset`, volume deletion
(`docker compose down -v`) and clearing wallet or browser journals.
`npm run demo:preset -- stop` retains the selected project's volumes.

## Isolated launch checks

### Browser pair

Run from the repository root with dependencies, Playwright Chromium and
archive access configured. Choose two unused ports and a new project name.
The example starts a six-portfolio preset and **writes two launches** through
the live wizard using public demo account 18 (at least 10 USDC plus gas).
The subshell keeps the test settings separate from the regular demo.

```sh
(
  set -eu
  export FUSION_PRESET_PROJECT="fusion-demo-indexed-pair-$(date -u +%Y%m%d%H%M%S)"
  export DEMO_APP_PORT=13004 DEMO_RPC_PORT=18549 DEMO_HISTORY=6
  export FRONTEND_URL="http://127.0.0.1:$DEMO_APP_PORT"
  export RPC_URL="http://127.0.0.1:$DEMO_RPC_PORT"
  export EVIDENCE_DIR="test-results/$FUSION_PRESET_PROJECT"
  echo "$FUSION_PRESET_PROJECT"
  npm run demo:preset
  npm run demo:preset -- verify
  mkdir -p "$EVIDENCE_DIR"
  export FUSION_BASE_FORK_FILE="$EVIDENCE_DIR/fork.json"
  docker cp "$FUSION_PRESET_PROJECT-anvil-1:/demo/fork.json" "$FUSION_BASE_FORK_FILE"
  LAUNCH_PAIR=1 CLAIM_LOCAL_VAULT_BROWSER_WRITES=1 \
    node --import ./scripts/register.mjs tests/browser/clanker-vault.browser.mts
  npm run demo:preset -- stop
)
```

The driver compares wallet and app block hashes on chain 31337, launches
AAPLc and NVDAc portfolios and checks both appear once in Markets before
reload. It verifies metadata and holdings after reload. Keep the screenshots,
receipts and `result.json` in the evidence directory. To exercise the other
browser origin, use `http://localhost:$DEMO_APP_PORT` for `FRONTEND_URL` in
a separate run. Keep the same origin throughout any recovery.
With an unapproved demo wallet, set `REJECT_FIRST_APPROVAL=1` to decline the
first wallet request before broadcast, refresh the review and then run both
purchases. The driver checks that the declined request spent nothing.

If verification or the driver fails, the subshell exits before stopping the
project. Re-export `FUSION_PRESET_PROJECT` with the printed name and the same
ports and history before inspecting, verifying or stopping it. Check submitted
hashes and receipts before any retry.

### Fork matrix

The matrix targets **only** a prepared, disposable copy named
`fusion-demo-indexed-launchqa` with app port 13021 and RPC port 18566.
It checks the Compose port mappings, fork pin, deployment and public account
11 (at least 20 USDC plus gas). It needs unique, funded, open TST and BTRIO
leaf vaults in the active factory and BTRIO's three registered Clanker routes.
A fresh cStock preset lacks these fixtures. If the copy is unavailable,
leave the original demo and its TST vault untouched.

Run the read-only eligibility and quote checks first. Capture the JSON Lines
output in a new file for every run.

```sh
(
  set -eu
  export FRONTEND_URL=http://127.0.0.1:13021
  export RPC_URL=http://127.0.0.1:18566
  mkdir -p test-results
  evidence=$(mktemp -d test-results/launch-matrix-XXXXXX)
  echo "$evidence"
  node --import ./scripts/register.mjs tests/fork/launch-matrix.mts > "$evidence/review.jsonl"
)
```

For an authorized write run on that disposable copy, add `--execute` after
`launch-matrix.mts` and redirect to `"$evidence/execute.jsonl"`. This submits
four purchases covering TST, equal TST/BTRIO, a single stock and ten mixed
assets. Check for four verified purchases. A failure can leave earlier
purchases mined. Preserve the evidence and reconcile them before continuing.
To run only the remaining purchases after checking the receipts, list the
desired scenario symbols after `--execute`. The symbols are `QATST`,
`QAPAIR`, `QASTOCK` and `QATEN`. This skips the general eligibility
sweep and runs the selected scenarios with fresh reviews and simulations.

## Expanded local fork

Use a separate Compose project and data volume for the Base-compatible
node. Keep the original volume intact. The local Linux amd64 override
`docker/demo-base.compose.yaml` mounts the following Base Anvil binary
and enables `--base` via `DEMO_BASE_PRECOMPILES=1`.

```sh
mkdir -p .demo-local/base-foundry
(
  cd .demo-local/base-foundry
  curl -fsSL https://github.com/base/base-anvil/releases/download/v1.5.1/foundry_v1.5.1_linux_amd64.tar.gz -o foundry.tar.gz
  echo '9fc087a687e48ec626bcac9d86e67737f7cf095d11bd2033227fe4ccbdcb14ff  foundry.tar.gz' | sha256sum -c -
  tar xzf foundry.tar.gz anvil
)
```

Start the node with the Base override after the vault override. The local
`fusion-demo-base` project uses separate volumes populated from the earlier
demo. Older Anvil snapshots need a format conversion on the copy. Preserve
account state, historical states, blocks, receipts and logs. The local
migration changed the EIP-1559 transaction wrapper to type `0x2` and
omitted incompatible debug traces. Verify the previous head hash and
portfolio counts before deploying.

### Fixed-route deployments

To reproduce the initial USVB, USVR and USVC seeds, copy the v2 manifest to
`.demo-local/vault-rollout/previous-deployment.json` and run this command
against its isolated funded fork. Choose a fresh manifest path per deployment.

```sh
RPC_URL=http://127.0.0.1:18548 \
  node --import ./scripts/register.mjs scripts/contracts/deploy-clanker-vault-local.cts \
  --previous-manifest .demo-local/vault-rollout/previous-deployment.json \
  --manifest .demo-local/vault-rollout/clanker-vault-final.json
```

The earlier `--base-markets` deployment uses fixed Clanker routes. It
preserves earlier v5 and v2 portfolios and skips duplicate demo seeds.
Run this example only against the corresponding isolated Base project.

```sh
RPC_URL=http://127.0.0.1:18548 \
  node --import ./scripts/register.mjs scripts/contracts/deploy-clanker-vault-local.cts \
  --base-markets --previous-manifest .demo-local/vault-rollout/clanker-vault-final.json \
  --manifest .demo-local/vault-rollout/base-markets.json
docker exec fusion-demo-base-anvil-1 test ! -e /demo/base-markets.json && \
  docker cp .demo-local/vault-rollout/base-markets.json fusion-demo-base-anvil-1:/demo/base-markets.json
```

Set `DEMO_VAULT_MANIFEST=/demo/base-markets.json` for this fixed deployment
and omit the indexed override. Use matching app and RPC ports for browser checks.

## Using the demo

Set `FRONTEND_URL` and `RPC_URL` explicitly for the intended
project. On the fixed deployment, to verify
the original 14 stocks and six Clanker tokens without a wallet, run
`node --import ./scripts/register.mjs tests/browser/vault-base-markets.browser.mts`.
It searches the live picker in three baskets and checks the funding status of every selection.

Once each configured registry has at least one portfolio, run the read-only
combined list check against the seeded demo. For the default preset ports use

```sh
FRONTEND_URL=http://127.0.0.1:3000 RPC_URL=http://127.0.0.1:8545 \
  node --import ./scripts/register.mjs tests/browser/unified-vaults.browser.mts
```

It compares the initial three-page buffer with all configured factories' creation logs,
scrolls the table on desktop and mobile and verifies detail links after reload.
It also checks automatic scrolling, pause, keyboard navigation and reduced
motion in the news bar. The bar uses the Discover ticker's registered
portfolios in server order. On the fork it shows vault value and the
per-share valuation or their availability status. Only source-chain rows
with a registration timestamp show a launch date, since the demo advances
the fork clock while seeding.

Open `/launch` on the selected app origin. The four steps use
the Strategy V4 layout with a single portfolio share. Set the name, symbol
and artwork in Identity. On the Basket step,
search for AAPLc in Stocks or AX1 in Clanker. USOV is also available.
Indexed search uses verified launch evidence. On the fixed deployment, the
backend supplements provider results with approved assets from the fork.
Absent price history stays unavailable and the supplemental row has no Trending
rank. On the upgraded demo, USVB and USVR are seeded vaults and USVC holds shares of both. Fresh indexed presets use the D-series cStock portfolios.

Set the weights in Basket. The first purchase has a 5 USDC cap including fees and a fixed 1% slippage allowance. Unspent USDC is returned. Network gas is separate. The Fee step
shows separate buy and sell rates, a 100 USDC example and the split between
basket accumulation and the creator. Review & launch shows the spending
limit and composition. Connect a wallet on the configured network to check
the actual quote, including fees, before signing.

The identity step accepts an artwork upload. Returning users can resume
the current local draft. Check the live picker on an indexed demo with
at least 151 Clanker launches using
`node --import ./scripts/register.mjs tests/browser/indexed-catalog.browser.mts`.

The funded browser test creates a portfolio and uses a second local wallet for
a buy and sale. When a parent is supplied, it also buys and sells its shares, leaving the
original holders' shares in place. The test delays receipt visibility during a
reload to check that the wallet submits the purchase once. Run it only against
a disposable copy. The optional parent and its children must belong to the
active factory for this test. Use the following example while the seeded
USVC factory is active. Omit `VAULT_BROWSER_NESTED_VAULT` after upgrading.

```sh
manifest=.demo-local/vault-rollout/clanker-vault-final.json
parent=$(node -p 'require("./" + process.argv[1]).demoVaults.find(v => v.symbol === "USVC").address' "$manifest")
FRONTEND_URL=http://127.0.0.1:13003 RPC_URL=http://127.0.0.1:18548 \
CLAIM_LOCAL_VAULT_BROWSER_WRITES=1 VAULT_BROWSER_LIVE_CATALOG=1 \
  VAULT_BROWSER_NESTED_VAULT="$parent" EVIDENCE_DIR=test-results/clanker-vault/browser-live \
  node --import ./scripts/register.mjs tests/browser/clanker-vault.browser.mts
```

For a funded mixed launch on a disposable expanded or indexed demo with
AX1 and AAPLc routes, replace `VAULT_BROWSER_NESTED_VAULT="$parent"` with
`VAULT_BROWSER_BASE_MARKETS=1` in the driver command. This leaves a Base
Leaders portfolio backed by AX1 and AAPLc on that copy.

The [partner integration specification](CLANKER-VAULT-PARTNERS.md) describes
the separate USDC receiver and what requires agreement with Clanker.

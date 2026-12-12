# Clanker Vault local demo

The Clanker Vault demo uses the funded local Anvil fork of Base block
68,001,374. Its deployment script verifies the fork identity and refuses to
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
copy of the seeded fork. The example below uses project `fusion-demo-indexed`,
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
  docker compose -p fusion-demo-indexed -f compose.yaml \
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
LOCAL_BASE_RPC_URL="http://127.0.0.1:$DEMO_RPC_PORT" \
  node --import ./scripts/register.mjs scripts/contracts/deploy-clanker-vault-local.cts \
  --indexed-markets --previous-manifest .demo-local/catalog/previous.json \
  --manifest .demo-local/catalog/indexed.json
indexed_demo_compose exec -T anvil test ! -e "$DEMO_VAULT_MANIFEST" && \
  indexed_demo_compose cp .demo-local/catalog/indexed.json "anvil:$DEMO_VAULT_MANIFEST"
```

`--indexed-markets` includes all 14 stock pools, starts with no Clanker routes
and skips new demo seeds. The manifest carries the v2 registry and up to six
previous v5 factories. Keep the staged file for restarts. The indexed override
sets `CLANKER_INDEX_FILE=/var/lib/fusion/clanker.sqlite` on the separate
`demo-catalog` volume. `CLANKER_BASE_RPC_URL` defaults to
`BASE_FORK_UPSTREAM_RPC_URL` and must point to Base chain 8453.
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
export LOCAL_BASE_RPC_URL="http://127.0.0.1:$DEMO_RPC_PORT"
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
Compose overrides. It uses project `fusion-demo-indexed`, app port 13000 and
local RPC port 18545. On the first start it fetches the Linux amd64 Base Anvil
release below if missing and verifies the archive and executable checksums.

A new fork funds the 20 public demo accounts before deploying the indexed
factory and its local preview. Account 2 launches 96 portfolios with bundled
artwork, rotating through the 14 cStocks using the UI client's fixed 5 USDC
first purchase and 1% slippage. Account 3 buys shares of each for a budget
of 1–5 USDC. This preset uses actual local mint and deposit transactions.
On the first start, wait for the preset-ready message before using the
app. The launcher stops and restores the new fork once after population to
save a complete checkpoint and enable periodic snapshots. This keeps
snapshot writes out of the initial minting run. The Clanker index can
continue filling while portfolios are visible.

To exercise a smaller, independent fork, export the following variables
in a separate shell before running the commands. Keep the same values
when restarting, verifying or stopping that project.

```sh
export FUSION_PRESET_PROJECT=fusion-demo-indexed-small
export DEMO_APP_PORT=13004 DEMO_RPC_PORT=18549 DEMO_HISTORY=6
npm run demo:preset
npm run demo:preset -- verify
npm run demo:preset -- stop
```

Startup preserves the running node and volumes. It validates the fork,
deployment, accounts and funding before starting the app. Completed seed
receipts are replayed from the journal without minting or refilling wallets.
On a previously upgraded fork the active manifest must name the original
deposit factory. The existing seed cohort remains in that factory, while
additional user launches stay visible. Verification checks mint events,
receipts, supply, artwork, and the shared wallet and app head.

If the provider hits a quota, restore archive access before retrying.
A pending bootstrap marker, missing chain state, mismatched scenario or
unconfirmed transaction requires inspection. Preserve the state, metadata
and catalog volumes together. Never remove a marker or reuse the project
for a different fork to force a restart. The stop command retains volumes.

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
LOCAL_BASE_RPC_URL=http://127.0.0.1:18548 \
  node --import ./scripts/register.mjs scripts/contracts/deploy-clanker-vault-local.cts \
  --previous-manifest .demo-local/vault-rollout/previous-deployment.json \
  --manifest .demo-local/vault-rollout/clanker-vault-final.json
```

The earlier `--base-markets` deployment uses fixed Clanker routes. It
preserves earlier v5 and v2 portfolios and skips duplicate demo seeds.
Run this example only against the corresponding isolated Base project.

```sh
LOCAL_BASE_RPC_URL=http://127.0.0.1:18548 \
  node --import ./scripts/register.mjs scripts/contracts/deploy-clanker-vault-local.cts \
  --base-markets --previous-manifest .demo-local/vault-rollout/clanker-vault-final.json \
  --manifest .demo-local/vault-rollout/base-markets.json
docker exec fusion-demo-base-anvil-1 test ! -e /demo/base-markets.json && \
  docker cp .demo-local/vault-rollout/base-markets.json fusion-demo-base-anvil-1:/demo/base-markets.json
```

Set `DEMO_VAULT_MANIFEST=/demo/base-markets.json` for this fixed deployment
and omit the indexed override. Use matching app and RPC ports for browser checks.

## Using the demo

The browser checks default to ports 13000 and 18545. Use the exported
endpoints above for an isolated copy. On the fixed deployment, to verify
the 14 stocks and six Clanker tokens without a wallet, run
`node --import ./scripts/register.mjs tests/browser/vault-base-markets.browser.mts`.
It searches the live picker in three baskets and checks the funding status of every selection.

Once each configured registry has at least one portfolio, run the read-only
combined list check against the seeded demo with
`node --import ./scripts/register.mjs tests/browser/unified-vaults.browser.mts`.
It compares the initial three-page buffer with all configured factories' creation logs,
scrolls the table on desktop and mobile and verifies detail links after reload.
It also checks automatic scrolling, pause, keyboard navigation and reduced
motion in the news bar. The bar uses the Discover ticker's registered
portfolios in server order. On the fork it shows vault value and the
per-share valuation or their availability status. Only source-chain rows
with a registration timestamp show a launch date, since the demo advances
the fork clock while seeding.

Open [the launch wizard](http://localhost:13000/launch). The four steps use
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
the local demo. The optional parent and its children must belong to the
active factory for this test. Use the following example while the seeded
USVC factory is active. Omit `VAULT_BROWSER_NESTED_VAULT` after upgrading.

```sh
manifest=.demo-local/vault-rollout/clanker-vault-final.json
parent=$(node -p 'require("./" + process.argv[1]).demoVaults.find(v => v.symbol === "USVC").address' "$manifest")
CLAIM_LOCAL_VAULT_BROWSER_WRITES=1 VAULT_BROWSER_LIVE_CATALOG=1 \
  VAULT_BROWSER_NESTED_VAULT="$parent" EVIDENCE_DIR=test-results/clanker-vault/browser-live \
  node --import ./scripts/register.mjs tests/browser/clanker-vault.browser.mts
```

For a funded mixed launch on the expanded or indexed demo, use
`CLAIM_LOCAL_VAULT_BROWSER_WRITES=1 VAULT_BROWSER_LIVE_CATALOG=1 VAULT_BROWSER_BASE_MARKETS=1 node --import ./scripts/register.mjs tests/browser/clanker-vault.browser.mts`.
This leaves a Base Leaders portfolio backed by AX1 and AAPLc on the local fork.

The [partner integration specification](CLANKER-VAULT-PARTNERS.md) describes
the separate USDC receiver and what requires agreement with Clanker or Revvy.

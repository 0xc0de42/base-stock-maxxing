# Fusion portfolios on Base

Create deposit-index portfolios backed by Clanker and Bankr basket assets. Existing native portfolios retain their registered identity and supported operations.

## Start here

### Funded demo accounts

Both Docker Compose and `npm run demo:local` seed 20 public test accounts with
1,000 ETH, 1,000,000 USDC, 1,000,000 USDT and 100 WETH each before population.
See [Demo initial setup](docs/DEMO.md) for addresses and public test private keys,
asset contracts, initial/current balance reports, and instructions for both modes.
These known keys are for the disposable local fork only; never send real funds.


For a containerized demo on **macOS (Apple Silicon or Intel)**, see the
[Docker Desktop setup](docker/README.md). `docker compose up --build` starts a
persistent Base fork, deploys and funds the index contracts, serves the frontend,
and runs the demo population script. An archive-capable Base RPC in `.env` is
required; Node and Foundry run inside the containers.

The application selects its issuance model from `frontend/config/deployment.json`. The new **deposit-driven index** model (`issuanceModel: "deposit"`) buys basket backing with USDC and mints all initial shares to the funding wallet. Later deposits mint proportional shares; redemptions burn them. There is no fixed supply, reserve purchase or separate creator buy. Shares are ordinary ERC-20 tokens; native Clanker tax/reward settings and automatic DEX liquidity are not part of this model.

Both models use the original Fusion interface: navigation, market list, asset picker and four-stage launch wizard. Deposit-driven actions are integrated into those views; there is no separate index dashboard.

For a new isolated fork deployment, from `contracts/` run:

```bash
LOCAL_BASE_RPC_URL=http://127.0.0.1:21886 node scripts/deploy-index-local.cjs --manifest /absolute/path/to/index-deployment.json
```

For an existing native application, copy the confirmed index manifest to `frontend/config/index-deployment.json` in the running frontend. Keep its native `deployment.json` unchanged. The app defaults new creation to deposit-index shares and discovers both models; manifests must use the same chain and USDC. Set `BASE_RPC_URL` to the fork where both deployments exist and restart. For an index-only application, `npm run import:index-deployment -- /absolute/path/to/index-deployment.json --replace` selects the standalone model. See [the refactor plan](DEPOSIT_INDEX_REFACTOR.md) for accounting and integration boundaries. Full redemption permanently closes a portfolio; donations outside its deposit methods are excluded from backing accounting.

Native deployments use a shared chain and settlement token. The wizard selects the factory for the new share. Each basket asset is checked independently, so approved Clanker and Bankr constituents can be combined on either venue. Discover reads both registries. A market row selects its own pool and router for Quick Buy.

### Run the dual-venue fork suite

Use a fresh QA checkout and the pinned fork described below. Set `LOCAL_BASE_RPC_URL` to its loopback origin. Register a QA launchpad and deploy both systems on that same fork. The registration helper uses Anvil account 6 and returns the pad ID. At the repository pin the first new pad is 17.

```bash
node contracts/scripts/register-bankr-fork-pad.cjs
node contracts/scripts/deploy-local.cjs --venue clanker --typed-routes --manifest /tmp/qa-clanker.json
node contracts/scripts/deploy-local.cjs --venue bankr --typed-routes --launchpad-id 17 \
  --max-supply 1000000000000000000000000000 --manifest /tmp/qa-bankr.json
npm run import:deployment -- /tmp/qa-clanker.json
npm run import:deployment -- /tmp/qa-bankr.json
```

Set the QA frontend’s `BASE_RPC_URL` to the same fork, start it and export its loopback origin as `FRONTEND_URL`. Fund creator account 2 and buyer account 3 with USDC using the funding instructions below. Seed one mixed portfolio on each venue with `node frontend/scripts/seed-dual-fork.mjs /tmp/qa-markets.json`. Set `CLANKER_TEST_MARKET_TOKEN` and `BANKR_TEST_MARKET_TOKEN` from its output. Use a separate local node with another chain ID for `ALTERNATE_WALLET_RPC_URL`.

Registered-row Quick Buy cases verify vault issuance and refunds. Reward, liquidity and history fixtures use explicit secondary pool trades. If a legacy seed has insufficient issuance inventory, set `QA_PREPARE_ISSUANCE_INVENTORY=1`: the runner performs a normal 90% creator in-kind redemption only inside each affected case’s snapshot, records its receipts, and restores afterward. This fixture does not establish 100% initial creator ownership. `QA_CASE_TIMEOUT_MS` bounds each case (default ten minutes).

Use an isolated Anvil cache or `--no-storage-caching` when switching upstreams, especially when a previous fork used another local Anvil as its upstream. Before reusing an exported state, verify known token code and decimals against the pinned archive; a successful startup alone does not establish complete historical state.

```bash
npm run qa:fork -- --dual W1 T1 M1
npm run qa:fork -- --dual MX1
npm run qa:fork -- --dual ALL
```

For M3, use one recently traded pool and one quiet pool per venue. On a copy of the seeded head, run `node frontend/scripts/seed-dual-fork.mjs /tmp/qa-history.json /tmp/qa-markets.json`. This creates the quiet pools and buys once if a new pool needs active liquidity. It then advances the local clock past 24 hours, buys each original pool and verifies that both quiet pools still have zero trades in the window. The output gives the values for each venue’s `TEST_EMPTY_MARKET` (token) and `TEST_TRADED_MARKET` (tradedToken) variables, prefixed with `CLANKER_` or `BANKR_`. Set `M3_FRONTEND_URL` and `M3_LOCAL_BASE_RPC_URL` to the copy’s app and RPC before running `--dual ALL`. The runner uses that clock for M3 and the original clock for launches. Each runner invocation writes a per-case summary and restores the fork after each case. [Scenario matrix](INTEGRATION_PLAN.md) · [Bankr acceptance criteria](BANKR_INTEGRATION_PLAN.md)

### Local Base fork

Use Node 22–24, npm and Foundry's Anvil. Install the project dependencies from
the repository root.

```bash
npm run setup
```

Start Anvil in its own terminal. The project pins Base mainnet (chain ID `8453`)
at block `68001374`, with hash
`0xe59d9b04b4044d250b012a37c1dced71be412a66dd88cffae37cea3e5636d9a4`.
The local fork uses chain ID `31337`. The upstream RPC must serve state at the
pinned block. Set `BASE_FORK_UPSTREAM_RPC_URL` to an archive-capable Base RPC
if the public endpoint rate-limits the fork. You can keep this variable in the
repository root’s Git-ignored `.env` file. From the repository root, run

```bash
if [ -f .env ]; then . ./.env; fi
anvil --silent --mnemonic-random --host 127.0.0.1 --port 8545 --chain-id 31337 \
  --fork-url "${BASE_FORK_UPSTREAM_RPC_URL:-https://mainnet.base.org}" \
  --fork-block-number 68001374
```

Deploy the six packaged infrastructure contracts and USDT router from a second terminal. The script checks the
local chain, the pinned Base hash, native Clanker V5 wiring, and the deployed
Fusion contracts before writing `frontend/config/deployment.json`. The new
manifest records receipt hashes and block hashes.

```bash
node contracts/scripts/deploy-local.cjs
node contracts/scripts/deploy-local.cjs --verify
```

For a reset, stop and restart Anvil with the same command. Preserve the old
manifest at a new path of your choice before redeploying. The deploy command
refuses to overwrite it. Run `--verify` to check whether a manifest matches the
current fork, including receipts for manifests created by the current script.
Verification checks code and wiring on legacy manifests. The registry starts
empty after a fresh deployment. To test a second instance without touching the
active manifest, set `LOCAL_BASE_RPC_URL` to its loopback Anvil URL and pass
`--manifest /absolute/path/to/deployment.json` to both deployment commands.

Set `BASE_RPC_URL=http://127.0.0.1:8545` in `frontend/.env.local`, then start
the frontend.

```bash
npm run dev
```

#### Development wallet and token funding

The deploy script reports Anvil account #1, which starts with local ETH and is
separate from the deployer. A fresh Anvil mnemonic provides new local accounts
on each start. To test browser signing with your own dedicated
development account, connect the wallet to the **same RPC as the frontend's
`BASE_RPC_URL`**, chain ID `31337`, currency ETH, and fund its public address.
The deposit-index example uses `http://127.0.0.1:21886`; the Anvil example above
uses `http://127.0.0.1:8545`. These are different nodes, even with the same chain ID.
Use the app's local-network setup action to add the configured endpoint. If your
wallet already has chain `31337`, edit its RPC URL manually if the wallet keeps
the old URL. Restart the frontend after changing `BASE_RPC_URL`, then refresh the
launch quote. A missing wallet block means its RPC may be behind; differing
hashes at the same height mean the providers disagree and submission is blocked.

To verify deposit-index fork recovery and minting, run
`cd frontend && node scripts/index-fork-recovery.mjs` with Anvil available and
the frontend running (`FRONTEND_URL` defaults to `http://127.0.0.1:3228`).
This test clones the configured local fork into a temporary node, uses funded
fixture account #2, and verifies approval, simulation, spend limits, and received
shares for 850-USDC Noice-only and mixed baskets at 1% slippage. It stops the
temporary node without changing the app's fork.

```bash
node contracts/scripts/fund-local.cjs eth "$DEV_WALLET_ADDRESS" 10
```

Fund the same account with settlement and backing tokens by transferring
existing fork balances from a holder. The recipient defaults to Anvil account
#1 if omitted. The script checks the local fork and token balance, impersonates
the holder only for the local transfer, and verifies the recipient's exact
balance increase.

```bash
# USDC settlement at the pinned snapshot
node contracts/scripts/fund-local.cjs \
  0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
  0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB 10000 "$DEV_WALLET_ADDRESS"

# TE, a V5 backing-token funding example at the pinned snapshot
node contracts/scripts/fund-local.cjs \
  0xa4CCdeaeB02e574aaF89EB39bCa73169327dcCcc \
  0x37A08BC35A699DcAE713a58F043796a22C17314b 10000 "$DEV_WALLET_ADDRESS"
```

Use a holder with enough balance at the pinned block. Pulling tokens from a
pool changes local liquidity or custody, so use a holder outside the pools
under test. Funding proves a wallet received the specified tokens. Launch
eligibility, executable routes, and launch funding are checked independently.
The pinned Clanker factory uses USDC settlement. The separate USDT router
converts through the verified USDT/USDC pool in the same transaction as a share
deposit or withdrawal. Existing local deployments can add this router with
`node contracts/scripts/deploy-local.cjs --add-usdt-router` after preserving a
copy of their manifest. For a local USDT wallet balance, use the same funding
helper with token `0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2` and fork holder
`0xd92E0767473D1E3FF11Ac036f2b1DB90aD0aE55F`.

### Populated fork demo

Run `npm run demo:populate` to preview the portfolio sequence. The [population scenario and bot instructions](INTEGRATION_PLAN.md#populated-venue-demo) cover funding, historical seeding, one-minute live launches and restart. The [fork case runner](INTEGRATION_PLAN.md#replaying-the-fork-cases) exercises the wallet, trading, vault, treasury and recovery paths on separate fixtures.

### Quick Buy

The discovery list buys the selected token with a preset USDC amount. Quick Buy
quotes the registered Uniswap pool before requesting any necessary USDC approval,
then simulates the swap before asking the wallet to submit it. Each submitted approval or swap gets its own
dismissible alert with a copyable transaction hash.

New Clanker deployments include `FusionQuickBuyRouter`. To add it to an existing
local fork, configure the fork RPC and run

```bash
node contracts/scripts/deploy-local.cjs --add-quick-buy-router --manifest /path/to/deployment.json
```

Point the frontend at the updated manifest. The frontend checks the deployed router
bytecode before requesting a signature.

### Validation

```bash
npm run validate
```

This compiles/tests the contracts, checks deployment sizes, checks TypeScript and frontend unit/integration tests, runs local common/native chain integrations, and builds the production frontend. No script in this validation command sends public-chain transactions.

## What is included

| Directory | Contents |
| --- | --- |
| `contracts/` | Independent Solidity implementation, Clanker and Bankr adapters and factories, shared vault accounting, inventory custody, V4 executor, V3 treasury guard, tests and ABI/bytecode exports. |
| `frontend/` | Live Next.js app, wallet integration, common Fusion adapter, venue-specific launch, reward and asset integrations, server RPC and metadata routes. |
| `scripts/` | Root task runner and confirmed deployment importer. |

The live frontend supports market discovery, wallet holdings/favorites, in-kind and settlement issuance/redemption, pool trades, creator revenue, treasury accumulation/retirement, holder rewards, basket creation, native asset search and spot valuation. It uses actual token decimals and real static-call previews. Approvals and final submission are separate wallet actions.

## Configure Base

1. Edit `contracts/config/deploy.example.json` with the deployment account, fixed supply, settlement asset and required native configuration. Review `contracts/docs/PARITY.md` and the native guide first.
2. From `contracts/`, set `BASE_RPC_URL` and run the read-only infrastructure planner:

```bash
node scripts/deploy.cjs --config config/deploy.example.json --out deployment-plan.json
```

The default command emits unsigned transactions only. Actual infrastructure deployment is a separate explicit operator action documented in `contracts/README.md`. Do not import the unsigned plan as a live deployment.

3. Once infrastructure deployment has produced its confirmed receipt file, run from this project root:

```bash
npm run import:deployment -- /absolute/path/to/confirmed-deployment.json
cp frontend/.env.example frontend/.env.local
```

4. Set the read-only `BASE_RPC_URL` in `frontend/.env.local`. Optional `PINATA_JWT` enables wallet-authorized metadata JSON publication. Restart the frontend. Use `npm run build` and `npm start` for a production Node server.

Import each venue’s confirmed deployment to merge its record into the native bundle. The importer derives the discovery start block from its deployment receipts. Use the Bankr configuration example for the Bankr pad ID and native settlement policy. The app verifies on-chain wiring. No private key goes in the frontend; users sign through their injected wallet. No actual deployment addresses or secrets are shipped.

## Native economics and migration limits

Clanker places the fixed supply into native liquidity. Creation must purchase the unissued reserve and minimum creator shares, in addition to funding their basket backing. The planner mines the native token salt and checks current native policy; only a funded full-call simulation can establish launch feasibility. Large reserve fractions can be expensive or impractical. Native v5 fee/allocation behavior is documented rather than represented as the old Fusion behavior.

Treasury swaps require the contracts' independent mature V3 reference pool and liquidity checks. Native V4 launch liquidity alone is insufficient. In-kind operations remain available independently of that oracle. Native fees, holder rewards and liquidity allocations follow Clanker's rules; percentages applied by the Fusion vault refer to net revenue it receives.

This is a new Base implementation. Existing Fusion holders, balances and backing have **not** been migrated. There is no automatic asset bridge, holder snapshot, proxy upgrade or exchange-ratio migration in this application. Historical analytics, fiat valuations and globally indexed activity also require additional data infrastructure. Current spot marks are in the settlement token and are separate from execution quotes.

No public-chain deployment or funding transaction was performed. Validation uses local production Fusion contracts and real upstream PoolManager/reference-pool components, with explicit native fixtures. Live native access, real launch funding and production integration still require verification against the intended deployment. This is an implementation candidate, not an audit claim.

## Further reading

- [Frontend setup and interface](frontend/README.md)
- [Integration architecture and extension points](frontend/docs/LIVE-INTEGRATION.md)
- [Clanker frontend/native details](frontend/docs/CLANKER-INTEGRATION.md)
- [Contract feature parity](contracts/docs/PARITY.md)
- [Contract accounting and architecture](contracts/docs/ARCHITECTURE.md)
- [Contract source references](contracts/docs/SOURCES.md)
- [V4 spot calculation provenance](frontend/docs/V4-SPOT-VALUATION.md)

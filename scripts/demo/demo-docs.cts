"use strict";
import fs = require("node:fs");
import path = require("node:path");
import { accounts, assets } from "./accounts.cts";
const fork = require("../../contracts/config/base-fork.json");
const allocation = Object.values(assets)
  .map((a) => Number(a.amount).toLocaleString("en-US"))
  .join(" / ");
const table = accounts()
  .map(
    (a) =>
      `| ${a.index} | ${a.role} | \`${a.address}\` | \`${a.privateKey}\` | ${allocation} |`,
  )
  .join("\n");
const assetTable = Object.entries(assets)
  .map(
    ([symbol, a]) =>
      `| ${symbol} | ${a.amount} | ${a.decimals} | ${"address" in a ? `\`${a.address}\`` : "Native currency"} |`,
  )
  .join("\n");
const text = `# Demo initial setup

This preset seeds **20 public Hardhat test accounts** on a disposable Base fork.
Every private key below is publicly known. Use a separate development wallet;
never send real funds to these addresses on any network.

## Start with Docker Compose

Follow the root README's Docker operations section to configure the archive RPC in
an ignored root .env, then run:

\`\`\`sh
sh docker/demo.sh start
# Once population finishes:
sh docker/demo.sh verify
\`\`\`

For an existing random-account demo, stop it without deleting its volumes and
choose a new project: \`COMPOSE_PROJECT_NAME=fusion-demo-funded sh docker/demo.sh start\`.
Use that project name for subsequent commands, or set it in .env. Existing data
is not migrated or silently refunded.

## Start directly on macOS or Linux (no Docker)

Install Node 22–24 and Foundry Anvil (tested with v1.5.1), available on PATH.
Set BASE_FORK_UPSTREAM_RPC_URL in the ignored root .env. From the repo root:

\`\`\`sh
npm run setup
npm run demo:local
# In a second terminal, after population completes:
npm run demo:local -- verify
\`\`\`

The launcher compiles contracts, builds the frontend, starts Anvil, deploys and
seeds, then populates and verifies using the same code as Compose. Ctrl+C stops
services gracefully; rerunning resumes the saved state without refilling.
Local state and reports live in .demo-local/ (override with DEMO_STATE_DIR).
Stop the process before deleting that directory to reset the disposable demo.
Frontend uploaded metadata remains in frontend/.fusion-metadata/.

Both modes default to http://127.0.0.1:3000, RPC http://127.0.0.1:8545,
chain ID **${fork.chainId}**, currency ETH. Uploaded identity metadata is shared
with the backend. Both services use FUSION_IDENTITY_ORIGIN as the canonical
metadata origin (default http://127.0.0.1:<DEMO_APP_PORT>), including uploads
made while browsing via localhost. Set it before starting both services to override.
To run both at once, give the host run
separate ports: \`DEMO_APP_PORT=13001 DEMO_RPC_PORT=18546 npm run demo:local\`.
Use the same environment overrides for verification. Wallets must use the
matching RPC port. Add token contracts below to see their balances.

## Allocation per account

| Asset | Initial amount | Decimals | Contract on Base fork |
| --- | ---: | ---: | --- |
${assetTable}

Bootstrap first clears inherited EIP-7702 delegation code from these public test
addresses on the local fork, so incoming ETH remains in the recipient wallet.
It retains their pinned-chain nonces, deploys, then seeds and verifies these exact
balances before population. The funding report records the original delegation
code for each address. Restart verification rejects changed wallet code. ETH is assigned through Anvil; USDC and bridged USDT are minted
using impersonated authorities **only on the verified local fork**. This updates
local token supply without taking tokens from pool reserves. WETH is produced
by depositing local ETH; final native ETH is then set to the allocation above.
The bootstrap checks loopback RPC, Anvil, chain ID, pinned block/hash, and all
20 account addresses before funding. No transactions go to Base mainnet.
USDT and WETH are available for wallet/testing flows; funding them does not add
new deposit routes to the application. The default portfolio scenario uses USDC.

## Accounts and public test keys

“Address” is the wallet address, not the full cryptographic public key. All
accounts derive from the public test mnemonic
\`test test test test test test test test test test test junk\`, using
\`m/44'/60'/0'/0/i\` where i is the account index. Amounts in the last column
are **ETH / USDC / USDT / WETH**, before population.

| Index | Role | Address | Public test private key | Initial allocation |
| ---: | --- | --- | --- | --- |
${table}

## What population creates

The default DEMO_HISTORY=96 creates 96 portfolio share tokens/vaults with
bundled meme artwork and three years of simulated history. They hold selections
from five existing basket assets (TEST, MIGRANT AID, SKINNY, ReBoot, Tt), using
six deterministic templates. These are not 96 new underlying assets. Basket
tokens are acquired with USDC, not preloaded into every wallet.

Account #2 creates each portfolio with a 10 USDC budget; account #3 deposits a
repeating 1, 2, 3, 4, 5 USDC budget. For 96 portfolios the maximum allocations
are 960 USDC and 286 USDC respectively. Actual spending and gas reduce their
balances; portfolio shares appear in those accounts. Historical creation is
sequential without an intentional delay. DEMO_LIVE_COUNT defaults to 0;
live creation has a minimum one-minute interval. See the Docker guide for the
image snapshot attribution and scenario settings, which apply to both modes.

The fork source is Base chain ${fork.upstreamChainId}, block ${fork.blockNumber},
hash \`${fork.blockHash}\`. Startup needs archive state at this block.

## Reports, restarts and reset

Both modes write these JSON reports into their state directory (/demo inside
Compose; .demo-local on the host):

- funding.json: all 20 addresses, public test keys, roles, verified initial
  balances, token contracts, and funding transaction receipts.
- balances-current.json: current balances when verification last ran, with a
  timestamp. Run verify again to refresh it after using the demo.
- bootstrap.json and deployment.json: scenario, chain checkpoint and contracts.
- population/: transaction journals, minted vaults and image assignments.

To read the Compose reports:

\`\`\`sh
docker compose exec anvil cat /demo/funding.json
docker compose exec anvil cat /demo/balances-current.json
\`\`\`

Restart verifies funding receipts and chain identity but preserves spent
balances. There is no automatic refill. To restore initial balances, use a
fresh project/state directory or explicitly reset the disposable demo. Interrupted
bootstrap leaves a pending marker and fails closed; restore a matching backup
or reset rather than rerunning partially completed funding.

This document is generated from scripts/demo/accounts.cts by \`npm run demo:docs\`.
`;
const target = path.join(__dirname, "../../docs/DEMO.md");
if (process.argv.includes("--check")) {
  if (fs.readFileSync(target, "utf8") !== text)
    throw new Error("Demo docs are stale; run npm run demo:docs");
} else fs.writeFileSync(target, text);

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

## Start the local demo

Use Node 22–24, npm and a Linux amd64 Docker engine with current Compose.
Run \`npm run setup\` from the repository root. Copy [.env.example](../.env.example)
to an ignored \`.env\` if one does not exist. Set \`BASE_FORK_UPSTREAM_RPC_URL\`
for Anvil and a separate read-only \`PONDER_BASE_RPC_URL\` for the one-hour
Base launch window. Set \`CLANKER_INDEX_ENABLED=0\` to run with stocks only.
The launcher verifies the finalized Base pin before deploying.

Choose a unique \`FUSION_PRESET_PROJECT\` beginning with \`fusion-demo-indexed-\`.
Keep the matching \`.demo-local/<project>.env\` private. It holds the local
PostgreSQL passwords and service token created at installation.

\`\`\`sh
npm run demo:local
# After population, in a second terminal
npm run demo:local -- verify
\`\`\`

Ctrl+C stops the foreground stack. Repeating the command verifies the saved
state before resuming. For detached operation use \`sh docker/demo.sh start\`,
then \`sh docker/demo.sh verify\` and \`sh docker/demo.sh stop\`.
Both commands use the same isolated Compose project. Only one demo can
own the wallet port at a time. The app opens at http://127.0.0.1:3000 and
the restricted wallet endpoint is http://127.0.0.1:8546 on chain
**${fork.chainId}**, currency ETH. Add the token contracts below to see balances.

See [fork runtime](architecture/FORK-RUNTIME.md) for fresh deployment,
resume, legacy import and backups. A fresh preset archives the previous
chain. Use a separate project for tests.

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

The default \`DEMO_HISTORY=96\` creates 96 portfolio vaults with bundled
artwork. Chipmakers holds NVDAc and AMDc. Big Tech holds AAPLc and MSFTc.
Tech Basket of Baskets holds equal target weights of their confirmed shares.
The remaining 93 portfolios rotate through the stock catalog. With
\`DEMO_CURATED=1\`, a fresh preset adds 17 curated portfolios.

Account #2 creates each original portfolio with a 5 USDC budget. Account #3
deposits a repeating 1, 2, 3, 4, 5 USDC budget. For 96 originals these caps
total 480 USDC and 286 USDC respectively. Actual spending and gas reduce
balances. The fork source is Base chain ${fork.upstreamChainId}. The chain
volume records the selected block and hash in \`/demo/fork.json\`.

## Reports and restarts

The chain volume contains the following files under \`/demo\`.

- \`funding.json\` records all 20 public accounts, their initial balances and receipts.
- \`balances-current.json\` records the last verification. Run verify again after trading.
- \`bootstrap.json\` and \`indexed.json\` identify the scenario, checkpoint and contracts.
- \`population/\` contains transaction journals, minted vaults and artwork assignments.

With the same project name exported in the shell, read the reports with

\`\`\`sh
docker compose -p "$FUSION_PRESET_PROJECT" exec anvil cat /demo/funding.json
docker compose -p "$FUSION_PRESET_PROJECT" exec anvil cat /demo/balances-current.json
\`\`\`

Restart verifies receipts and chain identity while preserving spent balances.
If bootstrap was interrupted, keep the pending marker, backup and journals
together. Reconcile the checkpoint before attempting another operation.

This document is generated from scripts/demo/accounts.cts by \`npm run demo:docs\`.
`;
const target = path.join(__dirname, "../../docs/DEMO.md");
if (process.argv.includes("--check")) {
  if (fs.readFileSync(target, "utf8") !== text)
    throw new Error("Demo docs are stale; run npm run demo:docs");
} else fs.writeFileSync(target, text);

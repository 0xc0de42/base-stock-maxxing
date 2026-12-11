# Demo initial setup

This preset seeds **20 public Hardhat test accounts** on a disposable Base fork.
Every private key below is publicly known. Use a separate development wallet;
never send real funds to these addresses on any network.

## Start with Docker Compose

Follow the root README's Docker operations section to configure the archive RPC in
an ignored root .env, then run:

```sh
sh docker/demo.sh start
# Once population finishes:
sh docker/demo.sh verify
```

For an existing random-account demo, stop it without deleting its volumes and
choose a new project: `COMPOSE_PROJECT_NAME=fusion-demo-funded sh docker/demo.sh start`.
Use that project name for subsequent commands, or set it in .env. Existing data
is not migrated or silently refunded.

## Start directly on macOS or Linux (no Docker)

Install Node 22–24 and Foundry Anvil (tested with v1.5.1), available on PATH.
Set BASE_FORK_UPSTREAM_RPC_URL in the ignored root .env. From the repo root:

```sh
npm run setup
npm run demo:local
# In a second terminal, after population completes:
npm run demo:local -- verify
```

The launcher compiles contracts, builds the frontend, starts Anvil, deploys and
seeds, then populates and verifies using the same code as Compose. Ctrl+C stops
services gracefully; rerunning resumes the saved state without refilling.
Local state and reports live in .demo-local/ (override with DEMO_STATE_DIR).
Stop the process before deleting that directory to reset the disposable demo.
Frontend uploaded metadata remains in frontend/.fusion-metadata/.

Both modes default to http://127.0.0.1:3000, RPC http://127.0.0.1:8545,
chain ID **31337**, currency ETH. Uploaded identity metadata is shared
with the backend. Both services use FUSION_IDENTITY_ORIGIN as the canonical
metadata origin (default http://127.0.0.1:<DEMO_APP_PORT>), including uploads
made while browsing via localhost. Set it before starting both services to override.
To run both at once, give the host run
separate ports: `DEMO_APP_PORT=13001 DEMO_RPC_PORT=18546 npm run demo:local`.
Use the same environment overrides for verification. Wallets must use the
matching RPC port. Add token contracts below to see their balances.

## Allocation per account

| Asset | Initial amount | Decimals | Contract on Base fork |
| --- | ---: | ---: | --- |
| ETH | 1000 | 18 | Native currency |
| USDC | 1000000 | 6 | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| USDT | 1000000 | 6 | `0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2` |
| WETH | 100 | 18 | `0x4200000000000000000000000000000000000006` |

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
`test test test test test test test test test test test junk`, using
`m/44'/60'/0'/0/i` where i is the account index. Amounts in the last column
are **ETH / USDC / USDT / WETH**, before population.

| Index | Role | Address | Public test private key | Initial allocation |
| ---: | --- | --- | --- | --- |
| 0 | deployer | `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266` | `0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 1 | interactive wallet | `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` | `0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 2 | creator | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` | `0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 3 | trader | `0x90F79bf6EB2c4f870365E785982E1f101E93b906` | `0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 4 | interactive wallet | `0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65` | `0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 5 | interactive wallet | `0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc` | `0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 6 | interactive wallet | `0x976EA74026E726554dB657fA54763abd0C3a0aa9` | `0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 7 | interactive wallet | `0x14dC79964da2C08b23698B3D3cc7Ca32193d9955` | `0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 8 | interactive wallet | `0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f` | `0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 9 | interactive wallet | `0xa0Ee7A142d267C1f36714E4a8F75612F20a79720` | `0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 10 | interactive wallet | `0xBcd4042DE499D14e55001CcbB24a551F3b954096` | `0xf214f2b2cd398c806f84e317254e0f0b801d0643303237d97a22a48e01628897` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 11 | interactive wallet | `0x71bE63f3384f5fb98995898A86B02Fb2426c5788` | `0x701b615bbdfb9de65240bc28bd21bbc0d996645a3dd57e7b12bc2bdf6f192c82` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 12 | interactive wallet | `0xFABB0ac9d68B0B445fB7357272Ff202C5651694a` | `0xa267530f49f8280200edf313ee7af6b827f2a8bce2897751d06a843f644967b1` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 13 | interactive wallet | `0x1CBd3b2770909D4e10f157cABC84C7264073C9Ec` | `0x47c99abed3324a2707c28affff1267e45918ec8c3f20b8aa892e8b065d2942dd` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 14 | interactive wallet | `0xdF3e18d64BC6A983f673Ab319CCaE4f1a57C7097` | `0xc526ee95bf44d8fc405a158bb884d9d1238d99f0612e9f33d006bb0789009aaa` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 15 | interactive wallet | `0xcd3B766CCDd6AE721141F452C550Ca635964ce71` | `0x8166f546bab6da521a8369cab06c5d2b9e46670292d85c875ee9ec20e84ffb61` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 16 | interactive wallet | `0x2546BcD3c84621e976D8185a91A922aE77ECEc30` | `0xea6c44ac03bff858b476bba40716402b03e41b8e97e276d1baec7c37d42484a0` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 17 | interactive wallet | `0xbDA5747bFD65F08deb54cb465eB87D40e51B197E` | `0x689af8efa8c651a91ad287602527f3af2fe9f6501a7ac4b061667b5a93e037fd` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 18 | interactive wallet | `0xdD2FD4581271e230360230F9337D5c0430Bf44C0` | `0xde9be858da4a475276426320d5e9262ecfc3ba460bfac56360bfa6c4c28b4ee0` | 1,000 / 1,000,000 / 1,000,000 / 100 |
| 19 | interactive wallet | `0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199` | `0xdf57089febbacf7ba0bc227dafbffa9fc08a93fdc68e1e42411a14efcf23656e` | 1,000 / 1,000,000 / 1,000,000 / 100 |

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

The fork source is Base chain 8453, block 68001374,
hash `0xe59d9b04b4044d250b012a37c1dced71be412a66dd88cffae37cea3e5636d9a4`. Startup needs archive state at this block.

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

```sh
docker compose exec anvil cat /demo/funding.json
docker compose exec anvil cat /demo/balances-current.json
```

Restart verifies funding receipts and chain identity but preserves spent
balances. There is no automatic refill. To restore initial balances, use a
fresh project/state directory or explicitly reset the disposable demo. Interrupted
bootstrap leaves a pending marker and fails closed; restore a matching backup
or reset rather than rerunning partially completed funding.

This document is generated from scripts/demo/accounts.cts by `npm run demo:docs`.

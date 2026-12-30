# Demo initial setup

This preset seeds **20 public Hardhat test accounts** on a disposable Base fork.
Every private key below is publicly known. Use a separate development wallet;
never send real funds to these addresses on any network.

## Start the local demo

Use Node 22–24, npm and a Linux amd64 Docker engine with current Compose.
Run `npm run setup` from the repository root. Copy [.env.example](../.env.example)
to an ignored `.env` if one does not exist. Set `BASE_FORK_UPSTREAM_RPC_URL`
for Anvil and a separate read-only `PONDER_BASE_RPC_URL` for the one-hour
Base launch window. Set `CLANKER_INDEX_ENABLED=0` to run with stocks only.
The launcher verifies the finalized Base pin before deploying.

Choose a unique `FUSION_PRESET_PROJECT` beginning with `fusion-demo-indexed-`.
Keep the matching `.demo-local/<project>.env` private. It holds the local
PostgreSQL passwords and service token created at installation.

```sh
npm run demo:local
# After population, in a second terminal
npm run demo:local -- verify
```

Ctrl+C stops the foreground stack. Repeating the command verifies the saved
state before resuming. For detached operation use `sh docker/demo.sh start`,
then `sh docker/demo.sh verify` and `sh docker/demo.sh stop`.
Both commands use the same isolated Compose project. Only one demo can
own the wallet port at a time. The app opens at http://127.0.0.1:3000 and
the restricted wallet endpoint is http://127.0.0.1:8546 on chain
**31337**, currency ETH. Add the token contracts below to see balances.

See [fork runtime](architecture/FORK-RUNTIME.md) for fresh deployment,
resume, legacy import and backups. A fresh preset archives the previous
chain. Use a separate project for tests.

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

The default `DEMO_HISTORY=96` creates 96 portfolio vaults with bundled
artwork. Chipmakers holds NVDAc and AMDc. Big Tech holds AAPLc and MSFTc.
Tech Basket of Baskets holds equal target weights of their confirmed shares.
The remaining 93 portfolios rotate through the stock catalog. With
`DEMO_CURATED=1`, a fresh preset adds 17 curated portfolios.

Account #2 creates each original portfolio with a 5 USDC budget. Account #3
deposits a repeating 1, 2, 3, 4, 5 USDC budget. For 96 originals these caps
total 480 USDC and 286 USDC respectively. Actual spending and gas reduce
balances. The fork source is Base chain 8453. The chain
volume records the selected block and hash in `/demo/fork.json`.

## Reports and restarts

The chain volume contains the following files under `/demo`.

- `funding.json` records all 20 public accounts, their initial balances and receipts.
- `balances-current.json` records the last verification. Run verify again after trading.
- `bootstrap.json` and `indexed.json` identify the scenario, checkpoint and contracts.
- `population/` contains transaction journals, minted vaults and artwork assignments.

With the same project name exported in the shell, read the reports with

```sh
docker compose -p "$FUSION_PRESET_PROJECT" exec anvil cat /demo/funding.json
docker compose -p "$FUSION_PRESET_PROJECT" exec anvil cat /demo/balances-current.json
```

Restart verifies receipts and chain identity while preserving spent balances.
If bootstrap was interrupted, keep the pending marker, backup and journals
together. Reconcile the checkpoint before attempting another operation.

This document is generated from scripts/demo/accounts.cts by `npm run demo:docs`.

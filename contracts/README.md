# Fusion contracts on Base

The native factory launches backed portfolios through Clanker v5 and binds its adapter, vault implementation, executor and inventory. See the [native deployment policy](../docs/architecture/clanker-only-launches.md). The deposit-index factory issues proportional vault shares. Its deployment and accounting are described in the [deposit-index refactor](../docs/architecture/DEPOSIT-INDEX.md).

## Native portfolio accounting

- Fixed ERC20 total supply; issuance releases fully collateralized reserve shares.
- Creator-funded basket creation, in kind or through atomic quote acquisition.
- In-kind and quote issuance/redemption, conservative rounding and nested Fusion constituents.
- Separate creator credit, shareholder accumulation cash and retirement cash.
- Native fee collection and issuance protection against undispatched strategy revenue.
- Proportional accumulation and share retirement back into inventory without a supply burn.
- Exact transfers, committed routes, slippage/deadline bounds and atomic rollback.

Clanker seeds all supply into native liquidity. Funding to buy the reserve is additional to basket collateral; large reserves can be impractical. Native v5 does not reproduce Fusion's former LP allocation or tax expiry.

Treasury swaps require a separate mature direct v3 reference pool. A fresh native launch does not provide that automatically. In-kind operations remain independent of the price guard. Native inaccessible rounding shares can also prevent complete closure. See the [full parity table](docs/PARITY.md) before selecting deployment economics.

## Build and test

Use Node 22–24 and npm. All dependency versions and package integrity records are pinned.

```bash
npm ci
npm run validate
```

`validate` compiles with local Solidity 0.8.39, optimizer 200, viaIR, Cancun; runs the complete package suite; and checks every production deployment's runtime/creation size. The EVM must support transient storage. Test doubles under `contracts/test` are never part of the deployment plan.

Tests use real upstream Uniswap PoolManager and v3 artifacts for execution/custody/oracle checks, plus explicitly mocked native launches. Local success does not establish live native pad access, a feasible launch quote or actual native reward/LP execution.

## Deployment plan

Set the deployer, settlement asset, cap and reference fee tier in `config/deploy.example.json` for Clanker. The example settlement asset is Base USDC; raw units must match the actual asset. Native dependencies are pinned to reviewed Base addresses.

Set `executionVersion: 2` in the deployment JSON to deploy `FusionExecutor` with typed V3/V4 basket routes. Omitting it preserves the legacy V4 executor. V3 paths support direct USDC pools or one intermediate WETH hop; each stored path uses a single protocol. Existing vault executors are immutable, so the new routing requires a new deployment. For an isolated local fork, run `node --import ../scripts/register.mjs ../scripts/contracts/deploy-local.cts --typed-routes --manifest /absolute/path/to/new-deployment.json` from this directory with `LOCAL_BASE_RPC_URL` set to the fork. The command compiles current sources and refuses to overwrite an existing manifest.

```bash
export BASE_RPC_URL='YOUR_BASE_RPC_URL'
node --import ../scripts/register.mjs ../scripts/contracts/deploy.cts --config config/deploy.example.json --out deployment-plan.json
```

By default this reads chain state and emits unsigned Clanker deployment transactions for the core contracts and configured routers. It does not send them. The output contains predicted addresses, constructor arguments, native code hashes and the exact nonce order. It refuses to overwrite an existing output file.

An operator may explicitly add `--broadcast` with a matching `DEPLOYER_PRIVATE_KEY` after reviewing the implementation and resolving the remaining integration gates. That mode sends infrastructure deployments and records transaction hashes/receipts; it never creates a portfolio or transfers basket backing. No secret is included in the plan. Preserve partial-deployment records and avoid concurrent transactions from that deployer.

## Native launch plan

After the Fusion infrastructure is deployed, prepare the venue's JSON input using [the native integration guide](docs/CLANKER.md), then:

```bash
node ../scripts/contracts/plan-clanker.cjs --config launch.json --manifest deployment-plan.json --out launch-plan.json
```

The launch planner is read-only. It predicts the vault/token, resolves native configuration, and reports blockers. A deployment manifest with only predicted, undeployed addresses is not sufficient. The exact funded creation call still needs simulation against the live native suite before submission. Use `--help` for the native input schema.

## Contract layout

| Path | Role |
| --- | --- |
| `contracts/clanker/FusionClankerFactory.sol` | Native-specific creation entry point. |
| `contracts/clanker/FusionClankerAdapter.sol` | Real native launch ABI, validation and fee integration. |
| `contracts/common/FusionVault.sol` | Basket, issuance/redemption, fee ledgers and treasury strategies. |
| `contracts/common/FusionInventory.sol` | Per-vault ERC6909 claim custody for inactive shares. |
| `contracts/execution/V4Executor.sol` | Exact-input/output v4 execution with ERC20 settlement and optional native ETH intermediate hops. |
| `contracts/execution/FusionExecutor.sol` | Version 2 executor retaining V4 calls and adding canonical V3 direct/WETH paths. |
| `contracts/execution/V3TwapGuard.sol` | Treasury-only mature reference price and liquidity bounds. |
| `contracts/vault/` | [Clanker Vault accounting](../docs/architecture/CLANKER-VAULT.md) and [USDC execution](../docs/architecture/CLANKER-VAULT-EXECUTION.md). |
| `dist/` | ABI and compiler bytecode exports for the core contracts and routers. |

Each deployed system owns its own adapter, factory, vault implementation, executor, guard and inventory credits. There is no upgrade administrator or creator backing-withdrawal function.

## Documentation

- [Architecture, accounting, API and deployment boundaries](docs/ARCHITECTURE.md)
- [Feature parity and native differences](docs/PARITY.md)
- [Clanker integration and planner inputs](docs/CLANKER.md)
- [Source references](docs/SOURCES.md)
- [Exact native ABI/source provenance](contracts/clanker/PROVENANCE.md)

This is a new Base deployment architecture, not a proxy upgrade or cross-chain bridge. Independent security review and actual Base native integration tests remain required before production funds are committed.

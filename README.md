# Fusion on Clanker — contracts and frontend

Tokenized portfolios on Base. The existing Fusion frontend is extended with Clanker discovery, smart contracts, wallet integration, and local-fork development tools.

## Start here

The original Fusion interface is the main application at `/`. Its simulation
adapter is currently retained while the live Clanker backend is integrated into
this interface. The separate live implementation remains available in source.

### Local Base fork

Start a local fork in a separate terminal (requires Anvil):

```bash
anvil --host 127.0.0.1 --port 8545 --chain-id 31337 --fork-url https://mainnet.base.org
```

Then run `node contracts/scripts/deploy-local.cjs` from this directory. This deploys
the packaged contract artifacts to the local fork and writes the frontend deployment
configuration. It refuses to overwrite an existing configuration. After resetting the
fork, preserve or remove the old local configuration before deploying again.
Set `BASE_RPC_URL=http://127.0.0.1:8545` in `frontend/.env.local`, then run `npm run dev`.

Connect a dedicated development wallet to RPC `http://127.0.0.1:8545`, chain ID
`31337`, currency ETH. Anvil accounts have local test ETH; launches also require
local settlement tokens and basket backing. The initial Fusion registry is empty.
All transactions stay on the local fork. The fork needs upstream RPC access to
read Base state and disappears when stopped unless separately saved.

Use Node 22–24 and npm. From this directory:

```bash
npm run setup
npm run dev
```


```bash
npm run validate
```

This compiles/tests the contracts, checks deployment sizes, checks TypeScript and frontend unit/integration tests, runs local common/native chain integrations, and builds the production frontend. No script in this validation command sends public-chain transactions.

## What is included

| Directory | Contents |
| --- | --- |
| `contracts/` | Independent Solidity implementation, native Clanker adapter/factory, shared vault accounting, inventory custody, V4 executor, V3 treasury guard, tests and ABI/bytecode exports. |
| `frontend/` | Live Next.js app, wallet integration, common Fusion adapter, Clanker launch/reward/asset integration, server RPC and metadata routes. |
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

The importer accepts only this venue's completed six-contract deployment, derives the discovery start block and copies public configuration. The app verifies on-chain wiring. No private key goes in the frontend; users sign through their injected wallet. No actual deployment addresses or secrets are shipped.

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

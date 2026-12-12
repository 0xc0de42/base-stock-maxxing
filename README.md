# Fusion portfolios on Base

Fusion portfolios hold baskets of Clanker tokens, approved Coinbase cStocks and
eligible Fusion shares. Discover lists registered portfolios. The Launch picker
offers All, Trending, Clanker, Stocks and Fusion. A listing alone cannot establish
whether a basket can be bought and sold on the selected deployment.

The [indexed vault demo](docs/architecture/CLANKER-VAULT-DEMO.md#indexed-local-deployment)
extends a funded local Base fork with a persistent [Clanker index](docs/architecture/CLANKER-INDEX.md)
and on-demand USDC route registration. It keeps earlier portfolios with their
owning factories.

## Coinbase cStocks in the Launch picker

The Stocks tab lists 14 selected Coinbase cStocks paired with native USDC on
Base. The [pool list](backend/src/catalog/cstockPools.json) fixes the contracts
for Stocks, Trending and All. Trending interleaves the tickers with Clanker’s
ranked tokens.

The backend fetches USD prices, 24h changes and 24h volume from DEX Screener
for those exact Aero CL10 pools. Supply value uses the Base token supply at
a recorded block. These are discovery metrics. The deployment still checks
execution separately. See the [catalog guide](docs/architecture/CATALOG-SERVER.md#coinbase-cstocks)
for sources, refresh behavior and tests.

## Getting started

### Indexed preset on localhost:3000

Use Node.js 22, an amd64 Linux Docker engine with Compose v2, curl and tar.
Set `BASE_FORK_UPSTREAM_RPC_URL` in the root `.env` to an archive-capable Base RPC.
The indexed preset downloads and verifies the pinned Base Anvil binary on first use.

```sh
npm run setup -- --preset   # Install dependencies, build and start the demo
npm run demo:preset -- restart  # Fresh finalized Base fork by default
npm run demo:preset -- resume   # Keep existing local trades and balances
npm run demo:preset -- verify
npm run demo:preset -- stop
```

Use the preset command for intentional Docker Compose restarts. The default
`FORK_MODE=fresh` archives the previous local chain, deploys fresh contracts,
funds wallets and seeds portfolios. To keep the existing checkpoint on every
start, set `FORK_MODE=resume` in .env. A plain `docker compose restart` reuses
the selected snapshot and skips the preset launcher. A finalized snapshot can
still predate new token launches. See the [recovery instructions](docs/architecture/CLANKER-VAULT-DEMO.md#repeatable-indexed-preset)
before switching back to an earlier local chain.

Open **http://localhost:3000**. The wallet RPC is **http://127.0.0.1:8545**
on chain 31337. A new project starts with 20 funded public test wallets and
96 minted portfolios. Fresh presets also fund each of the four additional wallets
in [accounts.cts](scripts/demo/accounts.cts) with 10,000 USDC, 100 ETH and 10 WETH.
`npm run demo:preset -- verify` reports each additional wallet's current balances
and whether it has 5 USDC and ETH for gas.
Resumed presets retain their balances without automatic refills. Use account 1 for an interactive wallet or accounts
2 and 3 to inspect the creator and buyer holdings. Never send real funds
to these public accounts. Connecting a wallet still requires your approval.

The [preset guide](docs/architecture/CLANKER-VAULT-DEMO.md#repeatable-indexed-preset)
covers smaller runs, upgrades and recovery. Plain `npm run setup` only installs dependencies.

### Earlier deposit demo with Docker Compose

On macOS, install Docker Desktop (Apple Silicon and Intel supported). On Linux,
install Docker Engine and Compose v2. No host Node or Foundry is needed.

From the repository root, copy the example **only if `.env` does not exist**:

```sh
cp .env.example .env
```

Set `BASE_FORK_UPSTREAM_RPC_URL` to an archive-capable Base RPC that serves the
pinned block, then start:

```sh
sh docker/demo.sh start
```

Open **http://localhost:3000**. Startup deploys contracts, seeds 20 public test
wallets, and creates 96 portfolios with bundled artwork. Each wallet initially
receives **1,000 ETH, 1,000,000 USDC, 1,000,000 USDT, and 100 WETH**.
These keys are publicly known: use them only on the disposable local fork.

```sh
sh docker/demo.sh verify  # After population finishes
sh docker/demo.sh stop    # Preserve the chain and journals
```

See [Demo setup](docs/DEMO.md) for addresses, public test keys, reports and reset
behavior, and the Docker operations section below for ports and project volumes.
Existing random-account demos require a fresh Compose project; preserve the old
volumes and choose a new `COMPOSE_PROJECT_NAME` in `.env`.

### Demo without Docker

Install Node 22–24, npm and Anvil v1.5.1 on your PATH. Configure the same root
`.env`, then run:

```sh
npm run setup
npm run demo:local
```

Ctrl+C stops the services gracefully. State remains in `.demo-local/`.
To run alongside Compose, use different ports:

```sh
DEMO_APP_PORT=13001 DEMO_RPC_PORT=18546 npm run demo:local
```

### Frontend development

For an existing deployment, configure `BASE_RPC_URL` and optionally
`FUSION_DEPLOYMENT_FILE` in root `.env`, then run `npm run dev`.
The root development commands and frontend `dev`, `build`, and `start` commands load root
`.env`. Exported shell variables take precedence. Next.js still supports
`frontend/.env.local` for frontend-only settings; values already supplied by the
shell/root environment take precedence. Demo launchers set their own local RPC
and runtime manifest explicitly. Root `dev` and `start` supervise Next.js and the
dedicated catalog backend; root `build` builds both. The backend defaults to port
3001 (`CATALOG_PORT`), with browser requests proxied through the frontend origin.
See [catalog service topology](docs/architecture/CATALOG-SERVER.md).

## Development and checks

```sh
npm run test:frontend  # Frontend unit/regression tests
npm run test:tooling   # Demo/tooling regression tests
npm run repo:check    # Layout, entrypoints, documentation links and ignore rules
npm run validate      # Contracts, frontend, local chain integration and build
```

[Development and deployment](docs/DEVELOPMENT.md) covers manual deployments,
legacy native models and wallet setup. The testing section below explains which
checks need isolated forks, configured fixtures or a running browser app.

## Repository layout

| Location | Purpose |
| --- | --- |
| `frontend/` | Next.js application, same-origin proxy and legacy API routes |
| `backend/` | Dedicated Node.js catalog HTTP service, aggregation and caches |
| `packages/` | Shared catalog contracts and pure provider identity/domain logic |
| `contracts/` | Solidity, Hardhat configuration, contract tests and exported artifacts |
| `scripts/` | Operational commands: demo, deployment, contract tooling, maintenance |
| `tests/` | Frontend unit, browser, integration and fork tests; historical investigations |
| `docker/` | Container build and Compose lifecycle shell commands |
| `docs/` | Current guides, architecture, open work, migration plan and historical archive |

The root package owns shared JavaScript tooling (`ethers`, `esbuild`, Playwright)
and has its own lockfile. `npm run setup` installs all three packages. Root
`node_modules` is now intentional; no package relies on a global installation.
Generated results, caches, local state and secrets are ignored by Git and Docker.

## Docker operations

Docker Desktop is supported on Apple Silicon and Intel Macs; Linux Docker
Engine with Compose v2 is supported as well. Node, npm and Foundry run inside
the image. The containers share Anvil's network namespace, and the published
ports bind to loopback only.

Copy `.env.example` to `.env` only when a root `.env` does not already exist.
Set `BASE_FORK_UPSTREAM_RPC_URL` to an archive-capable Base RPC serving block
68001374, then run:

```sh
sh docker/demo.sh start
sh docker/demo.sh logs
sh docker/demo.sh verify
```

The defaults are app port `3000`, RPC port `8545`, 96 historical portfolios,
the bundled 96-image catalog, and zero additional live portfolios. Change both
ports with `DEMO_APP_PORT` and `DEMO_RPC_PORT`. For a parallel instance use a
new `COMPOSE_PROJECT_NAME` and, for example, ports `13000` and `18545`.
Existing named volumes are preserved by `stop`; `reset` deletes the selected
Compose project's disposable volumes. A successful `bootstrap` or `populate`
service exits with code 0 while Anvil and the frontend remain running.

The demo seeds 20 public development accounts with 1,000 ETH, 1,000,000 USDC,
1,000,000 USDT and 100 WETH each. The keys are intentionally public and must
only be used on the local fork. The population journal is resumable and refuses
to replay uncertain transactions, changed fork blocks, or mismatched image
catalogs. `sh docker/smoke.sh` exercises fresh startup, metadata persistence,
asset transfers, full recreation and a no-refill fingerprint.

`DEMO_HISTORY` accepts 2–1000, `DEMO_LIVE_COUNT` adds one portfolio per minute
or accepts `continuous`, and `DEMO_LIVE_BUDGET` caps continuous mode. Large
runs can exhaust pinned pool liquidity. `DEMO_IMAGES=none` resumes an older
image-free journal. Images are a fixed CoinGecko pump.fun-category snapshot,
stored under `frontend/public/demo-images/` with source metadata and SHA-256
checksums in `frontend/config/demo-images.json`; refresh only before a new run
with `npm --prefix frontend run demo:images`.

For host mode, install Node 22–24 and Anvil v1.5.1, then run `npm run setup`
and `npm run demo:local`. State is stored in `.demo-local/`; use separate ports
when running beside Compose. `npm run demo:local -- verify` checks the same
deployment, receipts, balances, journals and app/RPC head agreement.

## Testing and evidence

Run the checks from the repository root. For a standalone source ZIP, initialize
a local Git repository with `git init` before running the repository checks.
Those checks inspect tracked files and ignore rules.

```sh
npm run test:frontend
npm run test:tooling
npm run test:discovery
npm run test:discover-rpc
npm run test:recovery
npm run test:shell
npm run test:index-chain
npm run repo:check
npm run validate
```

The frontend suite covers unit and browser regressions; tooling covers demo
funding, journals, loaders, runtime failures and test inventory. Local chain
integration covers native Clanker and deposit-index portfolios. Fork scenarios
are explicit opt-in checks through `npm run qa:fork -- --help`. Install Playwright browsers
with `npx playwright install chromium` when needed. Raw screenshots, traces,
receipts and logs belong in ignored `test-results/` or CI artifacts.

The TypeScript migration uses strict `tsconfig.tools.json`, pinned Node 22–24
support, `.mts` ESM and `.cts` CommonJS entrypoints, and the registered loader
in `scripts/register.mjs`. The pinned provenance planner and archived
investigations remain JavaScript by design. See
[TypeScript migration notes](docs/maintenance/TYPESCRIPT-MIGRATION.md).

The checked-in test inventories cover frontend, demo and tooling files, cases,
skips and todos. Compatibility fixture `tests/fixtures/tooling/funding-v1.json`
freezes the prior funding format and must not be regenerated from the current
producer. Historical investigations under `tests/archive` are evidence only;
extract reusable assertions into maintained fork or browser fixtures before
reviving them. The original H0/L2 screenshots are historical UI context, not a
current visual baseline.

The historical H0/L2 capture recorded a desktop 1440×1000 and mobile 390×844
Discover and `02 Vault` flow: hero and Community markets, wallet connection and
Favorites, the All/Selected/Clanckr/Trending picker tabs, sortable MCap, and a
20% KESTREL selection surviving a FERN search, Selected view and reload. It was
captured from commit `7db961ca04a61b0ad799d8a7c38a274cca812569` with a fixed
clock and synthetic catalog response. Reproduce it only from a detached
historical worktree; the capture script and PNGs remain under
`frontend/docs/ui-baseline/`.

`funding-v1.json` contains twenty intentionally public Hardhat accounts, four
decimal-string asset allocations and 62 synthetic receipt references. It is
replayed through the production verifier with a read-only provider. A schema
change must retain the fixture and add an explicit migration or rejection test.
Archived investigations may depend on historical ports, wallets, ignored
results, absolute Anvil paths or prior chain state; they are not supported as
fresh-clone entrypoints. One archived launch-funding flow targets removed UI and
must remain archived rather than weakening its assertions.

## Architecture and roadmap

See the [catalog server](docs/architecture/CATALOG-SERVER.md),
[vault execution](docs/architecture/CLANKER-VAULT-EXECUTION.md),
[native deployment policy](docs/architecture/clanker-only-launches.md) and
[open work](docs/OPEN-WORK.md). Historical plans remain under `docs/archive/`.

The active roadmap is organized around shared contracts, data aggregation, the
HTTP API, wallet sessions and WebSockets, transaction preparation/tracking, and
the UI refactor. Each screen must preserve partial data, expose retryable
outages, bind reviews to account/chain/block, and retain transaction hashes
across reloads. The catalog backend is now a dedicated TypeScript Node.js service
with a typed same-origin HTTP proxy. [Load v2](docs/architecture/LOAD-V2-COMPATIBILITY.md)
preloads discovery and picker destinations, then hydrates pending sources and
polls revisions. [Independent source refresh](docs/architecture/SOURCE-REFRESH.md)
separates registration from valuation. Browser transaction adapters persist a
[journal and verify receipts during recovery](docs/architecture/TRANSACTION-RECOVERY.md); transaction preparation remains in
the existing adapters. WebSocket transport remains future work. Codex owns
networking and adapters, while UI component changes remain with the UI owner.

The screen contract is: Discover starts with public configuration and a partial
verified catalog; portfolio detail retains available holdings when a price is
missing and names its snapshot block; the wizard preserves drafts during source
outages and marks unknown eligibility; tax and review show approval requirements,
policy changes, expiry, account and chain changes; success and activity retain
the hash while a receipt is pending. A wallet is required only for account-bound
actions and signing follows an explicit user action.

The intended delivery order is to capture the UI/test baseline, ship catalog
discovery through backend and picker, add revisioned updates and reconnectable
wallet sessions, migrate one transaction flow through preparation/signing/
tracking, then follow the UI refactor boundaries and run the full suites before
each merge gate. Open design decisions include one verified wallet across tabs, the first-wizard tax model, whether seven-day
change means assets-under-management or per-share performance, and stale-data
windows per provider.

## Documentation and package boundaries

The four maintained README files are this root guide, [frontend/README.md](frontend/README.md),
[backend/README.md](backend/README.md), and [contracts/README.md](contracts/README.md).
The frontend README covers the Next.js application and live adapters. The
backend README covers server routes, operational scripts, shared contracts and
fork/demo tooling. The contracts README covers Solidity, Hardhat, deployment,
native launch and accounting. Package-specific documentation stays close to
the relevant code; shared setup and operating instructions stay here.

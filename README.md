# Fusion portfolios on Base

Fusion creates deposit-index portfolios backed by baskets of Clanker and Bankr
assets. Creators receive the initial portfolio shares; later deposits and
redemptions adjust proportional ownership. Existing native portfolios retain
their supported operations.

## Getting started

### Demo with Docker Compose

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
behavior, and [Docker operations](docker/README.md) for ports and project volumes.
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
and runtime manifest explicitly.

## Development and checks

```sh
npm run test:frontend  # Frontend unit/regression tests
npm run test:tooling   # Demo/tooling regression tests
npm run repo:check    # Layout, entrypoints, documentation links and ignore rules
npm run validate      # Contracts, frontend, local chain integration and build
```

[Development and deployment](docs/DEVELOPMENT.md) covers manual deployments,
legacy native models and wallet setup. [Testing](docs/testing/README.md) explains
which checks need isolated forks, configured fixtures or a running browser app.

## Repository layout

| Location | Purpose |
| --- | --- |
| `frontend/` | Next.js application and its package dependencies |
| `contracts/` | Solidity, Hardhat configuration, contract tests and exported artifacts |
| `scripts/` | Operational commands: demo, deployment, contract tooling, maintenance |
| `tests/` | Frontend unit, browser, integration and fork tests; historical investigations |
| `docker/` | Container build and Compose lifecycle shell commands |
| `docs/` | Current guides, architecture, open work, migration plan and historical archive |

The root package owns shared JavaScript tooling (`ethers`, `esbuild`, Playwright)
and has its own lockfile. `npm run setup` installs all three packages. Root
`node_modules` is now intentional; no package relies on a global installation.
Generated results, caches, local state and secrets are ignored by Git and Docker.

See the [documentation index](docs/README.md), [open work](docs/OPEN-WORK.md),
and [TypeScript migration notes](docs/maintenance/TYPESCRIPT-MIGRATION.md).

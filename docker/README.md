# Local Base demo on macOS

The stack runs on Docker Desktop for both Apple Silicon and Intel Macs. Node,
npm and Foundry run inside Linux containers; no host installations are needed.
The images are pinned multi-architecture indexes. There is no host networking,
forced AMD64 emulation, or bind-mounted `node_modules`.

## Start

Existing random-account volumes require a new Compose project for this preset;
stop the old project and set `COMPOSE_PROJECT_NAME=fusion-demo-funded` in `.env`.
Old volumes are preserved; the new code refuses to silently change their accounts.

1. Install and start Docker Desktop with Docker Compose v2 or newer. Allow at
   least 4 GB of Docker memory; 8 GB is useful for builds and larger demos.
2. From the repository root, copy `docker/.env.example` to `.env` **only if you
   do not already have one**. Otherwise add the desired settings to the existing
   file. Set `BASE_FORK_UPSTREAM_RPC_URL` to an archive-capable Base mainnet RPC.
3. Run:

   ```sh
   sh docker/demo.sh start
   sh docker/demo.sh logs
   ```

Open <http://127.0.0.1:3000>. The first image build compiles Solidity and Next.js.
Bootstrap deploys the deposit-index contracts and seeds all 20 public Hardhat
test accounts with 1,000 ETH, 1,000,000 USDC, 1,000,000 USDT and 100 WETH each.
See [Demo initial setup](../docs/DEMO.md) for addresses, public test keys, reports,
and the equivalent host setup without Docker. Accounts #2 and #3 run population. The frontend
starts before population, so portfolios appear as they are created. The default
run creates 96 historical portfolios and exits successfully; Anvil and the UI
stay running. The historical scenario advances the local clock by three years.

`docker compose up --build` is also supported for foreground operation.
Use `sh docker/demo.sh status` to inspect all four services; a successful
`bootstrap` or `populate` service is expected to show `Exited (0)`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASE_FORK_UPSTREAM_RPC_URL` | Required | Archive Base RPC, available only to the Anvil service |
| `DEMO_APP_PORT` | `3000` | Host and container frontend port |
| `DEMO_RPC_PORT` | `8545` | Host and container wallet RPC port |
| `DEMO_HISTORY` | `96` | Historical portfolio count, 2–1000 |
| `DEMO_IMAGES` | `pump-fun` | Bundled 96-image catalog; `none` resumes an older image-free run |
| `DEMO_LIVE_COUNT` | `0` | Additional live portfolios, at one per minute; or `continuous` |
| `DEMO_LIVE_BUDGET` | `100` | Maximum live portfolios funded when using `continuous` |

Continuous mode stops at its explicit funding ceiling. Choose the ceiling before
starting; increasing it or changing history requires a reset. It does not fund
or run indefinitely. Very large runs can exhaust pinned pool liquidity even
when wallets have enough USDC. For a quick smoke test use `DEMO_HISTORY=6` and
`DEMO_LIVE_COUNT=1` on a fresh volume.

`start` rebuilds the application after source changes. Existing on-chain
deployments are reused; reset the demo when changing contract code or the fork
pin so bootstrap deploys the new version.

The fork pin comes exclusively from `contracts/config/base-fork.json`: upstream
chain 8453 at block 68001374 with its recorded hash, served locally as chain
31337. A provider that only serves recent state will fail preflight or route
validation. Upstream access remains necessary for uncached fork reads.

## Portfolio images

New demo portfolios include an image in their on-chain JSON metadata. The 96
images are a fixed market-cap-ranked snapshot of CoinGecko's **pump.fun
category**, downloaded to `frontend/public/demo-images/`. The source, timestamp,
rank, original image URL, token identity, and SHA-256 checksums are recorded in
`frontend/config/demo-images.json`. This is CoinGecko's category ranking, not a
live copy of pump.fun's leaderboard (its website required bot verification and
the older listing API was unavailable when this snapshot was prepared).

Each portfolio keeps its demo name and basket; only its artwork comes from the
ranked token. These are local demo portfolios, not copies of the original tokens.
Historical portfolios 1–96 use images 1–96; longer/live runs cycle the catalog.
Images are served locally, so localhost, 127.0.0.1, and forwarded app origins work
without external image requests. The downloaded bytes are not modified.

To explicitly refresh the snapshot before a **new** run:

```sh
npm --prefix frontend run demo:images
```

Rebuild after refreshing. Changing the catalog changes the population journal
identity; it cannot rewrite already minted, immutable metadata. To keep an old
image-free demo while starting the new one on the same ports:

```sh
docker compose down                         # Preserves the old project's volumes
COMPOSE_PROJECT_NAME=fusion-demo-images sh docker/demo.sh start
```

Set `COMPOSE_PROJECT_NAME=fusion-demo-images` in `.env` to use that project for
later start/stop/verify commands. To resume the old image-free project instead,
use its original project name and `DEMO_IMAGES=none`.

The deployment and population helpers require loopback URLs. All four containers
share Anvil's network namespace using `network_mode: service:anvil`; port
publication belongs to Anvil. Docker Desktop forwards host loopback to this
namespace. Change both ports through the variables above, not by editing just
the host side of a port mapping. No `host.docker.internal` setup is needed.

The browser wallet endpoint is `http://127.0.0.1:8545` (or `DEMO_RPC_PORT`), chain
31337, currency ETH. Use a dedicated development wallet. Its public address can
be funded with the existing helper, for example:

```sh
docker compose exec frontend node /app/contracts/scripts/fund-local.cjs eth YOUR_ADDRESS 10
docker compose exec frontend node /app/contracts/scripts/fund-local.cjs \
  0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
  0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB 100 YOUR_ADDRESS
```

The fork RPC exposes local unlocked accounts and development methods. Both
published ports bind to `127.0.0.1`; keep this as a local desktop demo.

## Stop, resume, verify and reset

```sh
sh docker/demo.sh stop       # Graceful shutdown; preserves named volumes
sh docker/demo.sh start      # Verifies existing deployment and resumes journal
sh docker/demo.sh verify     # After population exits: receipts, blocks, app/RPC agreement
sh docker/demo.sh reset      # Deletes this Compose project's demo volumes
```

Named volumes hold chain state, the public test mnemonic,
deployment and bootstrap records, population journals, and uploaded identity
metadata. They do not overwrite the host checkout's deployment configuration.
No RPC credentials or local `.env` files enter the image. `FUSION_DEPLOYMENT_FILE`
selects the runtime manifest while retaining packaged static configuration.

Use `stop`/`start` (or `docker compose down`/`up`) for a complete stack restart.
Recreating the network-owning Anvil container requires recreating its dependent
containers as well. Do not delete only one piece of the saved state. To back up
the demo, stop the entire stack and back up both project volumes together.

Anvil checkpoints every 30 seconds and on graceful exit, with historical states
preserved. Allow the two-minute shutdown grace period. A forced Docker shutdown
can leave chain state behind the journals; startup/resume fails instead of
replaying uncertain transactions. Restore a matching complete backup or reset
the disposable demo in that case.

If `runner.lock` survived a forced stop, first inspect the population logs. With
no manually launched runner using this volume, run:

```sh
sh docker/demo.sh recover-lock
docker compose up -d populate
```

This stops the Compose runner before removing only its lock. It never deletes
transaction journals. The runner still rejects mismatched blocks or unconfirmed
transactions. An interrupted bootstrap leaves `bootstrap.pending.json`; inspect
it with `docker compose exec anvil cat /demo/bootstrap.pending.json`, then restore
a complete backup or reset. Bootstrap does not automatically repeat funding.

## Validation

Unit/regression checks (for contributors with Node installed):

```sh
node --test docker/settings.test.cjs
npm --prefix frontend test
npm --prefix frontend run typecheck
docker compose config --quiet
```

On a fresh demo configured for six historical and one live portfolio, wait for
population to exit and run `sh docker/demo.sh verify`. Then stop/start the stack
and verify again. Repeat with defaults for the full 96-portfolio scenario.
The check reads every saved creation/deposit receipt and historical journal
block, and checks issued supply and the frontend's RPC view.

To automate fresh startup, receipt checks, metadata storage, full container
recreation, and a check that funding/journals did not change, run:

```sh
sh docker/smoke.sh
# Full population, in its own temporary Compose project:
DEMO_HISTORY=96 DEMO_LIVE_COUNT=0 sh docker/smoke.sh
```

This uses ports 18545/13000 by default and removes only its temporary test
project and volumes on exit. It uses the archive RPC configured in your `.env`.

With Playwright's Chromium installed, `node frontend/scripts/demo-images.browser.mjs`
checks that minted artwork renders and that all 96 image files decode in a real
browser. Set `FRONTEND_URL` when using a non-default app port.

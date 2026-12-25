# Fusion frontend — live Base integration

The confirmed deployment record selects the portfolio model. Native launches use Clanker. Deposit-index and Clanker Vault portfolios issue proportional shares. Each registered market uses its owning factory for transactions.

## Run

Use Node 22–24 and npm. From the project root:

```bash
npm run setup
npm run dev
```


After deploying the matching infrastructure, import its **confirmed** deployment record from the project root:

```bash
npm run import:deployment -- /absolute/path/to/confirmed-deployment.json
# If root .env does not already exist:
cp .env.example .env
```

Set `BASE_RPC_URL` in root `.env` and restart. The server reads `frontend/config/deployment.json`; private keys are never needed by the frontend. See `config/deployment.example.json` for a native manifest and `config/deployments.example.json` for its bundle form. The [indexed vault demo](../docs/architecture/CLANKER-VAULT-DEMO.md#indexed-local-deployment) uses a separate deployment manifest.

## Application and adapter boundaries

| Area | Implementation |
| --- | --- |
| Server settings, loaded once per process | `src/config/env.ts` |
| Settings the browser may see | `src/config/publicEnv.ts` |
| Fixed values, such as the chain ids, request timeouts, polling times and external addresses | `src/config/constants.ts` |
| [Structured logger](../docs/architecture/SPLIT-RUNTIME.md#frontend-logging) of the page and the server | `src/config/logger.ts` |
| Server start: reports refused settings, and later each request that throws | `instrumentation.ts` with `src/config/startup.ts` |
| Page start: reports the errors nobody catches | `instrumentation-client.ts` with `src/config/uncaught.ts` |
| [Error boundaries](../docs/architecture/SPLIT-RUNTIME.md#when-part-of-the-page-fails) of the sections, the page and the document | `src/fusion/shell/ErrorBoundary.tsx`, `SectionBoundary.tsx`, `PageFailure.tsx`, `app/error.tsx`, `app/global-error.tsx` |
| The deployment the page starts with, checked like on the server | `src/fusion/shell/appConfiguration.ts` with `live/deploymentConfiguration.ts` |
| Browser storage for settings, favourites and drafts, which may be blocked or full | `src/fusion/shell/storage.ts` |
| Saved quick buy and design settings, checked field by field | `src/fusion/shell/savedSettings.ts` with `discover/quickBuySettings.ts` and `design/savedDesign.ts` |
| Live views | `src/fusion/StandaloneApp.tsx`, `FusionView.tsx`, `live/OriginalLaunchReview.tsx` |
| Wallet session and signing | `src/fusion/live/wallet.ts`; `injectedWallet.ts` for the extension's events and first answers |
| Common Fusion operations | `src/fusion/live/backend.ts`, `types.ts`, `units.ts`, `confirmation.ts` |
| Registry and raw reads | `src/fusion/live/discovery.ts`, `useLiveSnapshot.ts` |
| Native launch/reward/route adapter | `src/fusion/live/venues/` |
| Active pool spot valuation (V3 and V4) | `src/fusion/live/valuation.ts` |
| Fixed deployment and read-only RPC | `app/api/config/` with `src/fusion/live/server/publicConfig.ts`, `app/api/rpc/` with `rpcProxy.ts` |
| Local identity uploads and reads | `app/api/identity/` with `src/fusion/index/server/identityUpload.ts` and `identityRead.ts` |
| Removed approval check | `app/api/local-approval-repair/` with `src/fusion/live/server/approvalRemoval.ts` |
| Read-only native launch preparation | `app/api/clanker/prepare/` with `src/fusion/live/server/clankerPrepare.ts` |
| Local vault route registration | `app/api/v1/assets/route-check/` and `src/fusion/index/routeCheck.ts` |
| Native asset search | `app/api/v1/load/` and `src/fusion/assets/`; only the backend requests Clanker |
| Optional signed IPFS metadata publication | `app/api/metadata/` with `src/fusion/live/server/metadataUpload.ts` |

The live UI never obtains transaction amounts from the demo model. Amounts remain `bigint` values in each token's actual decimals. Spot values are in the settlement asset, not automatically dollars. Native search results are candidates; adding one re-reads ERC20 metadata and verifies its route against chain state. Factory registration determines which portfolios appear in Fusion discovery.

## Browsing during a read outage

Discover uses the public catalog as soon as configuration is available. While
the shell is waiting for chain data, visitors can still search and scroll.
Holdings, detail, launch and Quick Buy require a working chain read. Retry
reads the chain again. Only an explicit connection action requests accounts.

The ticker retains the first ten portfolios from the accepted Discover
snapshot while the list scrolls. Discover shows unit value, supply value and
per-market backing. The asset picker also shows provider-reported 24-hour
changes and volume. Filtering Selected stays local, including during a retry.

## Transaction flow

1. Prepare the exact operation for the connected account, chain, factory and current block.
2. Review amounts, recipients, allowance requirements, limits, warnings and the simulation result.
3. Approve bounded amounts if required. Approval does not submit the portfolio operation.
4. The launch wizard and Quick Buy continue from the initiating click after approval. The wallet receives the final transaction after the funded simulation passes. A launch keeps its finalized salt across approval.
5. After the final wallet confirmation, the app verifies the receipt. A verified launch opens the share immediately. Market and holdings refresh in the background.

Use `/` to browse and `/launch` to open the wizard. Copy the URL of a verified market to link directly to `/portfolio/<share>?chainId=<chain>&factory=<factory>`. A bare share path also resolves through the configured hosts. A mismatched factory is rejected.

Plans are short-lived, retained in memory and checked against the current signer and deployment before submission. Account/network changes invalidate the view. Successful same-call fee replacements reconcile activity; cancellations and different-call replacements do not report the portfolio action as successful.

## Available live features

- Factory-discovered markets, token search, basket backing, wallet holdings and favorites.
- In-kind issuance/redemption and settlement-token issuance/redemption.
- Native-pool buys/sells with real executor simulation and positive slippage bounds.
- Creator fee collection/forwarding, guarded basket accumulation and share retirement.
- Native holder reward balances and account-bound claims.
- Basket construction, native asset lookup, verified direct routes, configured multihop routes, creator/native economics, metadata, bounded launch approvals and full creation simulation.
- Current pool spot price and basket NAV from the official PoolManager storage layout, with unknown values retained when coverage is incomplete.
- Browser-local activity and drafts scoped to the deployment and account.

## Configuration and operational boundaries

`BASE_RPC_URL` and optional `PINATA_JWT` are server-only. Metadata upload accepts a wallet-signed, origin-bound, expiring authorization; an existing IPFS/HTTPS metadata URI also works. Only the metadata JSON is uploaded; image upload/storage is outside this package.

The RPC route allows reads and simulations only. Wallet writes go through the user's injected EIP-1193 provider. `RPC_READS_PER_MINUTE` defaults to 24,000 individual JSON-RPC calls per server process; it must match the upstream provider plan. Public discovery checks for revisions every ten seconds while visible. The backend refreshes active registrations every five seconds and prices at a separate interval, normally sixty seconds. Native preparation and search have their own bounded concurrency.

Set `PUBLIC_APP_ORIGIN` to the exact public origin, such as `https://fusion.example.com`, if a reverse proxy rewrites the incoming Host header. Origin checks and signed metadata authorizations use the same public origin. Without that setting, the server uses the request Host and forwarded HTTP/HTTPS protocol.

The complete factory registry is read for each snapshot. This implementation is suitable for integration and initial operation; a larger public deployment should add a shared indexed/cache-backed read service and pagination. The process-local quotas are not a distributed deployment's global rate limiter. API failures leave search/enrichment unavailable without inventing prices or routes.


## Validation commands

From this directory:

```bash
npm run typecheck
npm test
npm run test:integration
npm run test:chain
npm run test:native-chain
npm run build
```

From the repository root, `npm run format:check:frontend` checks the formatting with Prettier and `frontend/.prettierrc.json`.

The chain runners use only local test contracts, including explicit native fixtures. They do not establish production native launch access, liquidity or funding. The root `npm run validate` runs the contract suite, frontend checks and production build together.

Optional live browser check, after the production build:

```bash
npx playwright install chromium
npm run test:browser:live
```

The runner starts its own local chain and frontend, uses public local test accounts, checks an actual bounded-approval-to-issuance flow, and restores the previous configuration afterwards. Unset `BASE_RPC_URL` when running this isolated test. Ports 8545 and 3097 must be free. An already installed browser can be used with `CHROMIUM_EXECUTABLE=/absolute/path/to/chromium`.

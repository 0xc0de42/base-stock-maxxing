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
| Fixed values, such as the chain ids, request timeouts, reply size limits, polling times and external addresses | `src/config/constants.ts` |
| [HTTP client](../docs/architecture/SPLIT-RUNTIME.md#frontend-requests) with a time limit, a size limit and typed errors | `packages/http/src/client.ts` and `body.ts` |
| Server routes: the same client for the backend service, and the JSON a browser sent | `src/fusion/catalog/service.ts`, `src/net/requestBody.ts` |
| The provider for the page's chain reads through `/api/rpc` | `src/net/chainProvider.ts` |
| [Structured logger](../docs/architecture/SPLIT-RUNTIME.md#frontend-logging) of the page and the server | `src/config/logger.ts` |
| Server start: reports refused settings, and later each request that throws | `instrumentation.ts` with `src/config/startup.ts` |
| Page start: reports the errors nobody catches | `instrumentation-client.ts` with `src/config/uncaught.ts` |
| [Error boundaries](../docs/architecture/SPLIT-RUNTIME.md#when-part-of-the-page-fails) of the sections, the page and the document | `src/fusion/shell/ErrorBoundary.tsx`, `SectionBoundary.tsx`, `PageFailure.tsx`, `app/error.tsx`, `app/global-error.tsx` |
| The deployment the page starts with, checked like on the server | `src/fusion/shell/appConfiguration.ts` with `parseIndexDeployment` from `packages/fusion-read` |
| Browser storage for settings, favourites and drafts, which may be blocked or full | `src/fusion/shell/storage.ts` |
| Saved quick buy and design settings, checked field by field | `src/fusion/shell/savedSettings.ts` with `discover/quickBuySettings.ts` and `design/savedDesign.ts` |
| Live views | `src/fusion/StandaloneApp.tsx`, `shell/FusionView.tsx` |
| Wallet session and signing. A wallet that is missing, refuses or has changed is a `Result` with a code from `walletFailure.ts` and the message to show, and no signer is handed out | `src/fusion/live/wallet.ts`; `injectedWallet.ts` for the app's requests to the extension and its events; `src/fusion/shell/walletAction.ts` for the wallet buttons of the shell, Discover and the launch review; `src/fusion/live/transactionAction.ts` for the buttons that launch, trade and quick-buy |
| Reads, quotes and calls of an index portfolio | `src/fusion/index/client.ts`; `deployments.ts` finds the deployment that owns a portfolio |
| The state of one portfolio. An address the deployment doesn't know, a portfolio wired to other contracts and one nested too deep are a `Result` with a code and the message to show. `market` rejects with that message. A failed read rejects with its own error, except a price: that holding's value stays unknown | `readMarket` in `src/fusion/index/marketRead.ts` |
| How USDC reaches an asset, its pool price and what an amount of it costs. An asset without a usable route, price or quote is a `Result` with a code and the message to show. `route` and `cost` reject with that message. A failed read rejects with its own error | `findRoute` and `quoteCost` in `src/fusion/index/assetPricing.ts` |
| Checks of what a person typed, each with a `Result` that carries a code and the message to show | `parseTokenAmount` in `src/fusion/live/units.ts`, `live/quickBuyTerms.ts`, `vaultFeeConfig` in `index/feePolicy.ts`, `parseSlippage`, `normalizePicks` and `checkLaunchTerms` in `index/quoteTerms.ts` |
| Quotes of a launch. A basket that has no price, can't keep its weights, fails its simulation or doesn't fit the budget is a `Result` with a code and the message to show. `prepareCreate` rejects with that message. A failed read rejects with its own error | `quoteLaunch` and `quoteCreationRows` in `src/fusion/index/launchQuote.ts` |
| Quotes of a deposit or a withdrawal. A closed portfolio, a refused amount and a trade that is too small or doesn't fit its limit are a `Result` with a code and the message to show. `prepareDeposit` and `prepareRedeem` reject with that message. A failed read rejects with its own error | `quoteDeposit` and `quoteRedeem` in `src/fusion/index/tradeQuote.ts` |
| Checks of a reviewed quote against the wallet, the deployment and the chain, then against its call, its current amounts and the USDC balance, before an approval or a signature. Then the simulation, and the same quote and allowance again right before the prompt. Each answers with a `Result`. `execute` and `executeLaunch` stop at a refusal and reject with its message, or with the `WalletForkError` when the wallet is on another fork | `checkQuote`, `verifyCall`, `checkEconomics`, `checkFunding` in `src/fusion/index/quoteReview.ts`, then `prepareSubmission` and `simulateSubmission` in `src/fusion/index/quoteSubmission.ts` |
| Basket backing, child fees and ordered settlement proofs. Only a reverted simulation allows a sizing retry after a simulation failure | `src/fusion/index/basketBacking.ts` |
| Transaction journal and recovery. A refused step is a `Result` with a code from `stepFailure.ts` and the message to show. A failed read before signing and a rejection in the wallet reject with their own error | `src/fusion/live/journal.ts`, `recovery.ts` |
| Checks of a mined transaction against its review, each with a `Result` that carries a code from `receiptFailure.ts` and the message to show. A failed read rejects, so that it can be retried | `src/fusion/live/receiptChecks.ts`, `indexReceipt.ts`, `vaultReceipt.ts`, and `indexDepositFill` in `src/fusion/index/quickBuy.ts` |
| Fixed deployment and read-only RPC | `app/api/config/` with `src/fusion/live/server/publicConfig.ts`, `app/api/rpc/` with `rpcProxy.ts` |
| Local identity uploads and reads | `app/api/identity/` with `src/fusion/index/server/identityUpload.ts` and `identityRead.ts` |
| Removed approval check | `app/api/local-approval-repair/` with `src/fusion/live/server/approvalRemoval.ts` |
| Read-only vault checks and explicit fork registration | `app/api/v1/assets/route-check/` and `route-register/` with `src/fusion/index/routeCheck.ts` and `routeSelection.ts` |
| Asset search | `app/api/v1/load/` and `src/fusion/assets/`; only the backend requests Clanker |

The live UI never obtains transaction amounts from the demo model. Amounts remain `bigint` values in each token's actual decimals. Spot values are in the settlement asset, not automatically dollars. Search results are candidates; adding one re-reads ERC20 metadata and verifies its route against chain state. Factory registration determines which portfolios appear in Fusion discovery.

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
- USDC deposits, USDC redemption and in-kind redemption, with reviewed limits and a funded simulation.
- Quick Buy from the list.
- Basket construction, asset lookup, verified direct and multihop routes, bounded launch approvals and full creation simulation.
- Current pool spot price and basket NAV from the official PoolManager storage layout, with unknown values retained when coverage is incomplete.
- Browser-local activity and drafts scoped to the deployment and account.

## Configuration and operational boundaries

The frontend server authenticates requests to Fusion. It sends validated chain reads separately to the restricted wallet listener without credentials. The browser can see the public wallet origin to add the fork network.

The RPC route allows reads and simulations only. Wallet writes go through the user's injected EIP-1193 provider. `RPC_READS_PER_MINUTE` defaults to 24,000 individual JSON-RPC calls per server process; it must match the upstream provider plan. Public discovery checks for revisions every ten seconds while visible. The backend refreshes active registrations every five seconds and prices at a separate interval, normally sixty seconds. Native preparation and search have their own bounded concurrency.

Set `PUBLIC_APP_ORIGIN` to the exact public origin, such as `https://fusion.example.com`. A new Clanker selection on a capable fork can request one registration after a read-only check. The frontend requires the configured origin for registration. Restoring a draft, changing blocks and checking again only read the route.

The complete factory registry is read for each snapshot. This implementation is suitable for integration and initial operation; a larger public deployment should add a shared indexed/cache-backed read service and pagination. The process-local quotas are not a distributed deployment's global rate limiter. API failures leave search/enrichment unavailable without inventing prices or routes.


## Validation commands

From this directory:

```bash
npm run typecheck
npm test
npm run build
```

From the repository root, `npm run format:check:frontend` checks the formatting with Prettier and `frontend/.prettierrc.json`, and `npm run lint:frontend` checks the code with ESLint and `eslint.config.mjs`: handled promises, no non-null assertions and the rules of hooks.

From the repository root, `npm run test:index-chain` runs the transaction journal on a local test chain. The root `npm run validate` runs the contract suite, frontend checks and production build together.

From the repository root, `npx playwright install chromium` and then `npm run test:faults`, `test:loading`, `test:shell`, `test:recovery` or `test:discover-rpc` run the browser checks that need no running app.

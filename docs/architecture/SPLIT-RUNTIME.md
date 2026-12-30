# Split development runtime

The isolated dev project is `fusion-demo-indexed-split`. All commands below run from the worktree root. Keep existing local and cloud volumes separate. Use Node 22, Docker Compose v2 or later and Linux amd64 for the pinned Base binary.

The operator selector is `ENV=DEV` locally and `ENV=STAGING` for automated staging releases. Compose forwards it to every application container. The local launcher derives the existing internal `APP_ENV=dev` compatibility value and refuses other `ENV` values; the release controller derives `APP_ENV=stage`. These internal aliases are not separate operator choices. Only explicit DEV allows the optional personal-wallet funding path.

## Setup

1. Run `npm run setup` on the clean worktree. Copy each `deploy/env/dev/*.env.example` to the corresponding filename without `.example` with mode 0600. Do not overwrite existing settings.
2. Put a shared random 32-byte hex `BACKEND_SERVICE_TOKEN` in frontend.env and backend.env. Generate **five distinct** 32-byte lowercase hex database passwords. Match the postgres password to the administrator URL in db-bootstrap.env and fill the four role passwords there. Place each role's password in its own connection URL, including both URLs in publish.env. Set the Anvil upstream only in anvil.env and the dedicated read-only `PONDER_BASE_RPC_URL` only in ponder.env. Keep all credentials out of logs and build contexts.
3. Run `docker build -f docker/Dockerfile -t fusion-split:dev .`. The current dev overlay uses a single image with different service commands. Set SPLIT_IMAGE in compose.env to the tag built.
4. Run `npm run demo:split -- init` once on an empty project. The launcher verifies the pinned Base executable and selects the fork before starting bootstrap. If initialization is interrupted inspect the existing volumes, pin, bootstrap and funding files before any retry.
5. Run `npm run demo:split -- status`. Check the app at http://127.0.0.1:34177 and the disposable wallet endpoint at http://127.0.0.1:8546. Confirm chain 31337 and pin before signing. Do not use real keys or funds. The wallet listener is intended for a trusted development machine only.
6. Run `npm run demo:split -- populate` for the original smoke scenario. Confirm on-chain receipts and journal state before resuming interrupted jobs. This command does not add the curated cohort.
7. Use `npm run demo:split -- stop` for a graceful checkpoint and `npm run demo:split -- resume` to verify and reopen the saved chain in a fresh index generation. Retain the matching database, chain, operations and identity volumes.

## Boundaries

The frontend authenticates to Fusion at `http://backend:3001`. Only the frontend and wallet publish development ports on loopback. The browser uses the wallet origin for signed sends. The frontend forwards approved reads to `http://anvil:8546` without credentials. Fusion has no default network route or node transport. It can reach the SQL endpoint and PostgreSQL.

The fork launcher owns the loopback queue on 8545 and Anvil on 18567. Trusted Ponder and reader processes share this namespace. Ponder binds SQL to its private network interface. The reader has no HTTP listener. Separate Unix sockets carry launcher runtime checks, local health probes, host deployment checks and privileged operations. See [the startup and recovery checks](INDEXER-RUNTIME.md).

## Frontend settings

`loadFrontendEnv` in [`frontend/src/config/env.ts`](../../frontend/src/config/env.ts) checks the settings of the Next.js server. Any `APP_ENV` selects the split deployment's settings, and without one the local app's apply. `frontendEnv` loads them when the server starts and keeps them, so a changed setting needs a restart. If a setting is missing or invalid, nothing is sent to the service and the request counts as answered with 503 `INVALID_SERVICE_CONFIG`. The read-only RPC proxy then sends nothing either and answers 502 `RPC_UNAVAILABLE`.

`/api/config`, identity uploads and the approval check take their settings and the deployment from the same place. With refused settings, `/api/config` answers `configured: false`, identity uploads answer 503 `IDENTITY_UNAVAILABLE` (500 `INVALID_IDENTITY_ORIGIN` if `FUSION_IDENTITY_ORIGIN` is the refused one), and the approval check releases nothing. `/api/identity/<sha256>` reads the local app's `FUSION_IDENTITY_DIRECTORY` or Fusion, and answers 503 with refused settings.

## Frontend logging

The page and the Next.js server log through `createLogger` in [`frontend/src/config/logger.ts`](../../frontend/src/config/logger.ts). Each event is one JSON line with `time`, `level`, `event` and the event's own fields. An `error` field holds the error's `name`, `message` and `stack`. The logger leaves out addresses and hex longer than a hash, such as a signature, but never put a secret or a setting's value in a field. The page writes to the browser's console from `info` up, and nothing is sent to a server.

The server writes warnings and errors to stderr and the rest to stdout. Its optional setting `LOG_LEVEL` is `debug`, `info` (the default), `warn` or `error`; any other value is refused like every other setting. When the server starts, [`startup.ts`](../../frontend/src/config/startup.ts) loads the settings. If one is refused, it logs one `config.invalid` line with the error `code` and the setting's name in `field`, and the server keeps running, so its routes answer as described above. With `LOG_LEVEL=debug` it logs `config.loaded` when they are accepted.

When a page or a route throws, Next.js answers the request itself and the server logs `request.failed` with the `route`, its `type`, the `method`, the error and its `digest`. The browser gets only that digest, and logs it with the failure of the page. The requested address and the headers are left out.

## Frontend requests

[`createHttpClient`](../../packages/http/src/client.ts) sends a request once and returns a `Result`. It never throws. Each request names its time limit, which includes reading the reply, and the largest reply it accepts. Both are in [`constants.ts`](../../frontend/src/config/constants.ts).

| Call | Gives |
| --- | --- |
| `send` | Any status with the bytes of its body, for contracts that describe their errors in the body |
| `read` | A 2xx reply that matches a schema |

| Error | Meaning |
| --- | --- |
| `CANCELLED` | The caller's signal ended the request |
| `TIMEOUT` | The time limit passed. `during` says whether the reply had started |
| `NETWORK` | The request or the connection failed. It has the `cause` and `during` too |
| `STATUS` | `read` got another status. It has the `status` and the time from `Retry-After`, if there was one |
| `BODY_TOO_LARGE` | The reply is over the size limit, and the rest was not read |
| `INVALID_BODY` | The reply is not JSON or doesn't match the schema |

Each caller turns these into its own codes. The page's requests for asset lists, the nested catalog, simulations, route checks, identity uploads, the approval check and `/api/config` use this client. Without a usable proof from the approval check, the approval stays pending.

The page's chain reads don't use this client. They go to `/api/rpc` through the ethers provider that [`chainProvider.ts`](../../frontend/src/net/chainProvider.ts) builds, with at most 50 reads in one request. It asks the node which chain it is on and never reuses an earlier answer. Wallet requests go through the wallet's own provider.

On the server, `serviceClient` in [`service.ts`](../../frontend/src/fusion/catalog/service.ts) is the same client for the backend service. Before it sends, it adds the address and, for a split deployment, the service token. Refused settings count as a 503 of the service. The routes under `/api/v1` for asset lists, assets, health, nested indexes and route checks use it, and so does the read of the runtime. They read what the browser sent with `readRequestJson` in [`requestBody.ts`](../../frontend/src/net/requestBody.ts), which has a size limit too. Any failure of the service gets the route's own answer, for example 503 `ASSETS_UNAVAILABLE`.

The routes for identities and the approval check use `serviceClient` too. `/api/identity/<sha256>` passes on the stored bytes unchanged, and reads and uploads keep the status of a refusal. The approval check answers 404 without evidence and 409 for any other refusal or a proof that doesn't match. All three answer 503 if Fusion gives no usable reply.

`/api/rpc` uses `serviceClient` in a split deployment and a plain client for the node of the local app. It waits `RPC_REQUEST_TIMEOUT_MS` and answers 504 `RPC_TIMEOUT` when that passes, when the connection times out first, or on a 408 or 504. A 429 stays 429 `RPC_CAPACITY`. Everything else, including a reply that doesn't answer every call of the request, is 502 `RPC_UNAVAILABLE`.

`/api/rpc` and the identity upload read what the browser sent with `limitedJson` in [`http.ts`](../../frontend/src/fusion/live/server/http.ts). It refuses another site, another content type and a body over the route's limit.

The settings, the deployment, the request body and the local app's stored identities reach these routes as a `Result`. A refusal has a code and either its own message or the cause ([`failure.ts`](../../frontend/src/fusion/live/server/failure.ts)). `/api/config` and the uploads of the local app answer with that text. The other routes answer with their own code.

## When part of the page fails

No single failure may blank the page. [`ErrorBoundary`](../../frontend/src/fusion/shell/ErrorBoundary.tsx) catches what throws while a component renders or in an effect, and logs `section.failed` with the section's name and the error.

| What fails | What the visitor sees | Section in the log |
| --- | --- | --- |
| A section: ticker, hero, stats, Discover, its list or holdings, launch, launch review, portfolio | A message and "Try again" in its place. The navigation and the other sections keep working | `ticker`, `hero`, `stats`, `discover`, `market-list`, `holdings`, `launch`, `launch-review`, `portfolio` |
| The Quick Buy review | The same message in the dialog. The buy can be cancelled, and nothing is signed without the review | `quick-buy-review` |
| The shell around the sections | The full-page failure screen with a retry. Transaction alerts stay | `shell` |
| Anything else in the app | The full-page failure screen with a retry | `app` |
| The page or the layout outside the app (`app/error.tsx`, `app/global-error.tsx`) | The same screen. The retry loads the document again | `page`, `layout` |

A failed section is also tried again when the visitor opens another page, or another list in Discover. A failed launch review takes its launch button with it. Boundaries don't catch errors in event handlers, timers and promises. Catch those where they happen. What nobody caught is logged as `page.fatal` with its `source` (`error` or `unhandledrejection`), and the page stays. A refresh by the shell that fails outside its own handling is logged as `shell.refresh.defect`, and the retry button works again. When the launch form's check of a picked asset fails that way, `basket.eligibility.defect` is logged, and the asset gets the usual message and "Check again". The copy buttons share [`copyText.ts`](../../frontend/src/fusion/ui/copyText.ts), which logs `clipboard.write.failed` when the browser refuses, and `clipboard.copy.defect` when the button's own reaction fails. Both launch forms read a picked image through [`launchImage.ts`](../../frontend/src/fusion/create/launchImage.ts), which logs `launch.image.unreadable` when the browser can't read the file, and `launch.image.defect` when anything else fails, such as an upload that rejects. The form then says that the upload failed. The buttons that launch, trade and quick-buy show their expected failures themselves. A failure they can't show is logged as `transaction.action.defect` with the `action`, and nothing is sent again ([`transactionAction.ts`](../../frontend/src/fusion/live/transactionAction.ts)). `npm run test:faults` breaks each of these in a real browser, except the holdings list.

The page checks the deployment it gets from `/api/config` before it renders anything from it. [`appConfiguration.ts`](../../frontend/src/fusion/shell/appConfiguration.ts) uses the same check as the server, `parseIndexDeployment`. If the deployment is missing, incomplete or native, the visitor sees that Fusion couldn't start, with a retry, and `config.failed` is logged with the `reason`.

A wallet extension can throw whenever the page calls it. [`injectedWallet.ts`](../../frontend/src/fusion/live/injectedWallet.ts) returns a failure to the code that asked for the visitor, and logs what nobody asked for: `wallet.listener.failed` when it refuses a listener, `wallet.read.failed` when it doesn't answer at page start, and `wallet.accounts.invalid` when it announces accounts that are not addresses. In the last case the page has no account until the wallet names a valid one. When a button of the shell, Discover or the launch review connects the wallet, switches its network or account, or adds the local network, the app shows the wallet's error as a message, except when the visitor declines to switch accounts. A failure that nothing handled is logged as `wallet.action.defect` with the `action` ([`walletAction.ts`](../../frontend/src/fusion/shell/walletAction.ts)).

A browser can block its storage, and storage can be full. The settings, favourites and drafts go through [`storage.ts`](../../frontend/src/fusion/shell/storage.ts), which never throws: what can't be read counts as not saved, and what can't be saved lasts for the visit. The launch page then says that the draft is kept for this session only. The wallet's active account and the transaction history have their own handling in `live/`.

Browser storage can also hold anything. [`savedSettings.ts`](../../frontend/src/fusion/shell/savedSettings.ts) checks each saved field of the quick buy and design settings. One that can't be used gets its default, and `settings.invalid` is logged with the storage `key` and the `field`, or only the `key` when nothing in it is readable. What was saved is never logged.

## Service settings

The [API configuration](../../backend/src/indexing/config.ts) verifies its database role, approved runtime, scope, deployment hash, instance, generation and service identity before binding. [Provisioning](../../scripts/indexer/provision.mts) verifies the deployment on the private queue and atomically publishes a sanitized binding. API, Ponder and reader each read this binding and receive a separate environment.

Local requests use the shared service token. Staging uses Vercel Preview OIDC and an explicit team, project and authorized deployment list. Replace the protected list at `/run/fusion/stage/preview/deployments` atomically and signal the backend with SIGHUP. An invalid update keeps the previous list. Test both the new Preview and rollback before removing the previous deployment.

## Checks and limits

Run `npm run test:split`, `npm run test:fork-startup` and `npm run test:indexer:wallet`. The launcher counts individual operations across all public requests and caps both request concurrency and request size. Internal verification and indexing retain queue capacity. The wallet rejects mixed write batches and submissions for other chains.

## Stage background processing

A single Ponder service follows 31337 and scans Base up to the verified pin. See [Clanker eligibility](CLANKER-INDEX.md) for the distinction between launch coverage and tradability. Check both alongside the local execution head, canonical coverage, scheduled watermark and oldest pending job.

## Recovering a removed stage approval

Follow the [staging operating procedure](INDEXER-CUTOVER.md). The fork launcher reads `/run/fusion/stage/approval/removal` from a separate read-only mount on each request. Missing evidence returns 404. Conflicting or unverifiable evidence returns 409. The launcher verifies the live fork, deployment, pending transaction and sender nonce. The browser checks the matching journal and approval state again before clearing an entry. Require fresh review before signing. A missing receipt alone is insufficient.

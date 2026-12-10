# Fusion Clanker frontend integration

This package connects the live frontend to the accompanying `FusionClankerFactory`, `FusionVault`, and `FusionClankerAdapter`. The native launch uses the reviewed Clanker v5 factory, launch-buy adapter, tax hook, and fee escrow. It creates the backed Fusion portfolio and its native token in one atomic transaction. The old interactive demo is isolated at `/demo` and supplies no live quotes or transactions.

## Configure the deployment

The frontend needs a confirmed deployment of the accompanying contracts. Set the package venue to `clanker` in `config/venue.json`, put the real deployment manifest in the fixed `config/deployment.json`, and set the server environment variable `BASE_RPC_URL`. The manifest must include the real Fusion factory, implementation, launch adapter, executor, price guard, inventory custody, settlement token, maximum supply, and deployment block. The configuration loader rejects placeholder addresses. Do not replace placeholders with native Clanker addresses: the frontend's `contracts.factory` is the deployed **Fusion** factory.

The server never takes an RPC URL, manifest path, artifact path, deployment override, private key, or arbitrary transaction from an HTTP request. `loadDeployment()` and `configuredRpc()` provide its fixed deployment and RPC. On Base, the Clanker planner additionally checks the reviewed native v5 deployment addresses and reciprocal wiring. Chain 31337 is supported for explicit local tests and receives a local-only warning.

Every contract read during a preparation uses the same block number where the RPC supports it. The planner checks the block hash again before returning. The browser verifies the same block hash and asks the deployed Fusion factory and adapter to reproduce the predicted vault and native token. The common engine also revalidates the configured deployment and constructs the transaction itself.

## Launch preparation

`src/fusion/live/venues/clanker.ts` exports `clankerVenue`, implementing the shared `VenueAdapter`. Its `prepareLaunch(context, draft)` calls the local read-only endpoint:

```text
POST /api/clanker/prepare
Content-Type: application/json
```

The request has exactly four top-level fields:

```ts
{
  creator: connectedAccount,
  expectedFactory: manifest.contracts.factory,
  chainId: manifest.chainId,
  draft: finalizedLaunchDraft
}
```

All bigint values are serialized as raw-unit decimal strings. The response is `{ schemaVersion: 1, plan }`; its plan contains the pinned block, exact `LaunchConfig`, predicted vault/token, required native launch fee, blockers, warnings, and native/economic details. The details also include the complete unsigned creation call as a cross-check. No transaction is sent by this endpoint or venue adapter.

The shared engine independently builds the complete creation call from the user's basket and revenue configuration. It calculates exact approval requirements, checks balances, simulates the complete call, and manages the wallet approval and execution phases. Approving a token does not launch the portfolio. After approvals, preparation is repeated with the same mined salt. Execution requires a fresh simulation. A policy change after preparation causes the on-chain adapter and simulation to fail closed.

### Finalize identity before mining

Name, symbol, metadata URI, connected creator, and native dividend flag must be fixed before preparation. The native token initcode depends on its native constructor configuration. The planner reads the actual initcode hash from the deployed adapter rather than rebuilding it from a guessed token implementation.

The deterministic identity uses these nested scopes:

```text
clone salt          = keccak256(abi.encode(creator, userSalt))
predicted vault     = CREATE2(FusionFactory, clone salt, EIP-1167 implementation initcode)
native creator salt = keccak256(abi.encode(predictedVault, userSalt))
native scoped salt  = keccak256(abi.encode(FusionClankerAdapter, native creator salt))
predicted token     = CREATE2(native token deployer, native scoped salt, native initcode hash)
```

The final token address must end in `cccc`. Both the vault and native salt are recomputed locally for each candidate; mining never performs an RPC call for each candidate. The final predictions and native salt registry are checked on-chain. A different creator using the same user salt has a different vault and native namespace.

The server reads the native initcode inputs again for the final vault after mining. A future native change that makes these inputs incompatible is a blocker. It does not silently accept the old prediction.

### Native options and units

The live launch form sends flat `draft.venueOptions`. The server validates an explicit allowlist and encodes the exact ten-word, 320-byte adapter options struct. It does not accept SDK-generated arbitrary launch calldata.

| Field | Type at the HTTP boundary | Meaning |
| --- | --- | --- |
| `version` | Integer `1`, optional | This adapter options version only. |
| `buyTaxRate`, `sellTaxRate` | Decimal string | Inclusive ordinary native fee; `100000000` means 100%. A 2% fee is `2000000`. |
| `dividendAllocationShare` | Decimal string | Holder share of the amount remaining after the native protocol fee. Must be strictly below `100000000`. |
| `minimumDividendHolding` | Decimal string | Raw 18-decimal share units. Must be zero when dividends are disabled. Native policy and supply bounds also apply. |
| `antiSnipeEnabled` | Boolean | Enables the native opening surcharge if current policy permits it. |
| `metadataEditable` | Boolean | Defaults to false. Native rights are assigned to the vault, which has no metadata-admin method. |
| `expectedConfigVersion` | Decimal string, optional | Pins the native factory configuration version; otherwise read from the preparation block. |
| `expectedQuoteRevision` | Decimal string, optional | Pins the native quote revision; otherwise read from the preparation block. |
| `expectedStartTick` | Signed integer, optional | Pins the native initial tick in its token-zero frame; otherwise read from native quote configuration. |
| `miningStartNonce` | Decimal string, optional | Local search starting point. The browser chooses a fresh cryptographic random range for each initial preparation; a direct HTTP request without this field defaults to zero. This is not part of the encoded adapter options. |
| `miningMaxIterations` | Integer, optional | Search bound, at most 262,144 candidates per request. |

The planner reads the current native fee bounds, protocol share/floor/cap, anti-snipe window, minimum dividend holding, launch-enabled flag, native launch supply, quote registration and decimals, quote revision, start tick, and tick spacing. It validates these against the requested options and immutable Fusion deployment.

The ordinary buy fee already includes the protocol fee. It is not charged a second time in displayed calculations. For example, with a 2% ordinary fee, a 0.5% protocol floor and 40% holder allocation of the remainder, the resulting trading-amount rates are 0.5% protocol, 0.6% holders, and 0.9% Fusion vault. The vault then divides the revenue it actually receives using its accumulation/retirement/creator configuration.

The vault's recorded buy-fee ceiling rounds the ordinary buy fee up to whole basis points. The opening anti-snipe surcharge is separate; retirement can fail during that native window.

## Purchase budget and collateral are separate

Clanker seeds the full native fixed supply into its launch pool. Preserving Fusion's unissued reserve therefore requires purchasing shares out of that initial liquidity. The minimum required purchase is:

```text
minimumPurchasedShares = maxSupply - seedShares + minCreatorShares
unissuedInventory      = maxSupply - seedShares
actualCreatorShares    = actualPurchasedShares - unissuedInventory
```

`seedShares` is the complete initial outstanding supply, including the shares that remain in the pool or native infrastructure. The initial basket backs all of those shares. It is not only collateral for the creator's allocation.

`quoteBudget` funds the native purchase and is **additional to basket backing**. The native launch fee is a further amount paid in the chain's native currency, and transaction gas is also additional. With in-kind creation, a basket containing the settlement token requires the sum of its collateral amount and the launch quote budget as the settlement-token allowance. With quote-funded creation, `maxQuote` must cover both the launch budget and all basket acquisition.

Buying a large unissued reserve can require prohibitive funds. The frontend does not invent a launch quote or derive a guaranteed budget from a constant-product model. The imported planner leaves `quoteBudgetIsSufficient` as `unverified`; the shared engine must successfully simulate the **complete** creation call with the requested budget, approvals, collateral and minimum acquired shares. A successful simulation is valid only for its chain state and cannot reserve that state.

The planner's original diagnostic constant-product ratio is explicitly labeled an illustration, not a native v5 quote. The live transaction uses native concentrated-liquidity execution and the actual adapter minimum-output constraint.

## Inventory, fees and holder dividends

Unissued shares move into `FusionInventory` under real PoolManager ERC6909 custody. The PoolManager holds the corresponding ERC20 shares and is a mandatory exclusion in the native holder dividend tracker. Unissued reserve therefore does not remain in the Fusion vault as a normal ERC20 holder across transactions. The integration verifies that mandatory exclusion before displaying or preparing holder claims.

Native vault revenue and holder dividends are separate flows:

| Flow | Authoritative read | Action |
| --- | --- | --- |
| Revenue owed to the Fusion vault | Official `FeeEscrow.owed(vault, settlementToken)` through the adapter/vault; `readClankerEscrowRevenue` provides a checked direct read | Common engine calls `FusionVault.claimRevenue()`, which collects and accounts for the received quote. |
| Revenue already accounted inside Fusion | Vault creator credit, accumulation cash, retirement cash, and pending revenue | Common engine calls the applicable vault action. |
| Holder dividends | The share token's actual `dividend()` tracker, `withdrawableDividendOf(account)`, exclusion state and eligibility threshold | `withdrawDividendsFor(account, false)` on that verified tracker. |

Native holder rewards are the pool's quote asset. They are not arbitrary dividend tokens selected by the old demo. The reward metadata is read on-chain, so six-decimal settlement tokens are represented correctly. The claim uses `unwrapWrappedNative=false`; a WETH dividend remains WETH and matches its displayed reward asset.

Before a holder claim, the module verifies Fusion registry membership, adapter token/vault/quote binding, native token registration, token factory, tracker owner and tax token, quote/reward token, hook, fee escrow, PoolManager, and mandatory manager exclusion. A redirected receiver or excluded wallet blocks the claim. `receiverOf(account)` is read from the real native contract; the native getter already resolves an unset receiver to the holder. The common engine repeats the claim preparation before execution and compares the target, calldata and value.

Past earnings can remain claimable after a wallet's current share balance drops below the eligibility threshold. Eligibility and accrued amount are therefore distinct UI values. An excluded account's recorded unpaid entitlement can still be reported, but it is not treated as currently payable.

The native platform's documented administrator powers remain part of the trust model, including receiver/exclusion changes and emergency recovery. A frontend check cannot freeze native administrative state between simulation and inclusion. See the accompanying contract provenance and source references for the native implementation.

## Capabilities and limits

- Creation, quote-funded issuance/redemption and in-kind issuance/redemption use the final contracts' atomic calls. There is no asynchronous vault request/claim lifecycle.
- Native automatic LP recycling, tax expiry, arbitrary holder reward assets, and custom initial LP percentage are unavailable in this Clanker adapter. Unsupported fields are rejected by the endpoint.
- Basket purchase routes must pass executor validation and have active PoolManager liquidity. The resolver checks a configured route when present. For direct settlement pairs it can recover the registered pool from V5 creator rights and hook configuration, the V4 factory and locker, or a registered Fusion vault. Weighted in-kind funding can price registered legacy V3 pools and V4 pools paired with settlement or WETH. WETH pairs use the canonical USDC/WETH fee-500 pool to express the mark in USDC. [Clanker V4 locker interface](https://github.com/clanker-devco/v4-contracts/blob/b004c2edda29fa282a16d5d1441a26484f70b37f/src/interfaces/IClankerLPLocker.sol)
- Accumulation/retirement also need the appropriate committed routes and sufficiently liquid, mature canonical V3 reference markets accepted by the immutable guard. A native V4 launch does not create that reference market. These requirements are returned as explicit warnings rather than assumed readiness.
- Native dividends can be directed to protocol during launch while no eligible holder exists. Unissued inventory is excluded through manager custody once the atomic creation is complete.

## Bounded read-only endpoint

The preparation route accepts at most 64 KiB of JSON, times out body reads after five seconds, validates same-origin requests when an Origin header is present, admits one active job per process, and keeps no work queue. It allows at most eight admitted preparations per client key and 24 per process per minute. Each RPC request has an eight-second timeout, and preparation has a 45-second deadline. Mining is capped at 262,144 candidates and yields periodically so aborts/timeouts can stop it. The concurrency lease remains held until outstanding work settles.

These are per-process controls. An operator running multiple instances should apply shared ingress limits and trust forwarded client headers only through its configured proxy. The browser also aborts its preparation request after 55 seconds. A bounded search can fail to find a suffix; retrying initial preparation in the browser chooses a fresh random range automatically. An explicitly chosen nonce or an already-mined salt is preserved. Direct HTTP clients can retry with a new `miningStartNonce` range while preserving the finalized input fields.

RPC credentials, raw provider errors and server filesystem paths are not returned to the browser. There is no signer, signing RPC, transaction submission or token approval inside the server planner. Its fixed ABI subset and reviewed-source hashes are recorded in `src/fusion/live/server/clanker-planner-provenance.json`.

## Optional public native index

`clanker-index.ts` exposes `searchClankerAssets(query, options)` and `readClankerLaunchEnrichment(token)`. It calls only the fixed public `https://www.clanker.world` API, requests Base (`chainId=8453`), validates every returned token address and chain, bounds requests/responses, and caches briefly. The index is optional display and asset-selection data. Fusion portfolios are discovered from the configured Fusion factory events and registry.

The parser uses documented token row fields for address/name/symbol. Recent and trending requests also read display metadata such as the HTTPS image URL. Base factory and token type must match a known Base Clanker deployment. On-chain checks determine constituent eligibility and available funding routes. Exact-address enrichment reads the separately documented market endpoint; missing, malformed or older-than-20-minute market values remain null. Missing volume is never converted into a zero activity claim. An API market-cap number is native index data, not the backed portfolio NAV or outstanding-supply valuation.

The market table, ticker, and launch picker use the public index for discovery, ordering, and metadata. Their financial values come from the configured deployment RPC on both the fork and Base. The table shows USDC spot prices from registered pools and values total token supply at that price. Change and volume cover the shorter of 24 hours and the period since deployment. Volume counts the absolute token amount in each registered-pool swap and values that turnover at the displayed spot price. An incomplete log read leaves volume unavailable. Hover over a row to see its valuation block. A confirmed Quick Buy prioritizes that token when the snapshot reaches the receipt block.

Clanker documents filtering and pagination on token search, including omission of some low-activity bulk launches in text or default-date searches. Search results cannot establish exhaustive discovery. No API credentials are needed for these public endpoints. If service access or browser CORS fails, manual token entry and on-chain Fusion registry discovery remain available.

Live checks on 2026-12-09 returned both versions through recent, trending, and text search. Exact-address lookups also returned the expected version for each sample. [Public token API](https://github.com/clanker-devco/DOCS/blob/main/api-reference/public/tokens.md)

## Validation

From the frontend directory:

```sh
npm run typecheck
node --test ../tests/unit/frontend/live-clanker.test.mjs
node ../tests/integration/live-clanker.integration.cjs
```

The last command expects the paired contracts project at `../contracts`. During development, set `FUSION_CONTRACTS_DIR` to that project's absolute path. It creates a fresh local Hardhat chain; it does not use a public RPC, deployment key, or live funds.

The focused tests cover raw six-decimal values, input allowlists, allocation limits, fee decomposition, response-intent binding, deterministic salt namespaces, fixed ABI/source integrity, endpoint admission/body bounds, verified tracker claims and rejection conditions, public index validation/freshness, recoverable mining retries, and verified native route discovery. The local integrated test exercises the actual vendored planner, JSON serialization, browser prediction checks and common transaction engine with the production Fusion contracts and official PoolManager inventory custody. It checks exact complete creation calldata, approval-only behavior, stable identity after approval, stale-policy rejection, insufficient acquired reserve rejection, successful creation, native escrow collection, and refusal to treat a mock registry entry as an initialized real trading pool.

Native launch pricing and acquired output are explicitly mocked in the local integrated test. This validation does not claim a successful Base fork, a sufficient real launch budget, or an independent security audit. A configured real deployment and successful exact-call simulation remain necessary before signing a production launch.

Contract-level details and verified native source provenance are in the paired `contracts/docs/CLANKER.md` and `contracts/contracts/clanker/PROVENANCE.md`.

> Archived historical record; commands and local evidence paths describe that
> session, not current entrypoints. See [documentation](../../README.md) and
> [open work](../../OPEN-WORK.md). Raw test-results links may be unavailable.

# Fusion V5 implementation plan — Ralph Wiggum loop

Status: core flows implemented and verified on local forks. The five-token launch acceptance is awaiting basket confirmation.
Branch: `feat/clanckr`
Target: a fully working application on a local fork of Base mainnet.

## Product requirements

- Preserve the original H0 and L2 layout, styling, columns, navigation, and interaction patterns. Connect their data and actions; do not replace the UI with the separate live interface.
- Launch every new portfolio as a Clanker V5 tax token. Fetch and display assets from all Base Clanker launch versions.
- Create tokenized portfolios backed by eligible Clanker tokens of any version, registered Fusion portfolio tokens, or a mix of both.
- Portfolio deposits use USDT to mint shares, and withdrawals redeem shares for USDT. Show the maximum USDT spend or minimum USDT payout before signing. Where a verified route is unavailable, explain why the USDT action is unavailable.
- Add a **Fusion** tab alongside the existing L2 tabs. It lists registered Fusion portfolio tokens for selection as constituents of a new portfolio. Show the tab even when empty, so the feature is discoverable.
- Keep selected assets and weights when switching tabs or searching.
- All combines discovered Base Clanker assets with registered Fusion tokens, deduplicated by chain and token address. Until Fusion tokens exist, All and Clanckr contain the same assets. Clanckr lists recent Clanker launches across all versions; Trending lists trending Clanker candidates across all versions; Fusion lists registered portfolio tokens.
- Trending counts are dynamic. Do not hard-code the previously observed 38: that number included the earlier, unfiltered feed.
- Use 50-asset UI loading increments and maintain at least 100 assets ahead where the source has enough results. Preload up to 150 per feed before dismissing the main loader, stopping at source exhaustion. Share underlying data and requests across All/Clanckr/Fusion.
- Public catalog inclusion is discovery, not proof of eligibility or permission to execute a trade.

## Current state and gaps

- The local Base fork and six deployed Fusion infrastructure contracts were verified earlier in this session. Revalidate them before use; processes and fork state are ephemeral.
- Catalog browsing, search, buffering, and H0 token presentation are connected to Clanker's public API. Discovery and portfolio issuance have separate version requirements.
- The original application host still uses a demo wallet/backend. Its creation form uses simulation-era calculations and cannot launch real portfolios.
- `src/fusion/live/backend.ts` already provides live reads, action/launch preparation, approvals, simulation, and execution. Reuse it behind the existing UI.
- The live native route resolver targets verified V5 pools. The vault supports exact-transfer nested constituents and in-kind funding; actual compatibility must be proven for each asset and operation.
- The current launch-readiness message prevents false success. Remove that blocker only when its corresponding live path is operational and tested.

## Ralph Wiggum execution loop

Repeat the following for the first unfinished milestone, keeping changes small and reviewable:

1. **Inspect:** read this plan, applicable repository instructions, working-tree changes, current deployment configuration, and the last iteration's evidence. Preserve unrelated user edits.
2. **Choose:** select one concrete acceptance case and identify the observable result that will prove it works.
3. **Implement:** connect the existing UI to the live contracts/backend. Use actual token decimals and integer amounts; never fabricate pool reserves, balances, routes, prices, or successful transactions.
4. **Verify:** run focused unit/integration checks, exercise the affected UI in a browser, and use local-chain reads/receipts to verify state changes where relevant.
5. **Inspect failures:** distinguish code defects, unsupported asset behavior, configuration errors, unavailable services, and missing product decisions. Fix what is in scope and repeat the same case.
6. **Record:** update the milestone checkbox and append an iteration entry with changes, commands/checks, results, transaction evidence, remaining failures, and the next concrete action. Mark a milestone complete only when all its acceptance criteria pass.
7. **Continue:** move to the next unfinished case. After relevant implementation changes, rerun the affected regression checks; do not repeatedly rerun unrelated checks without a reason.

### Loop boundaries and stop conditions

- Operate on the local fork only. No production deployment, mainnet writes, real-fund transfers, or private-key collection are authorized by this plan.
- Never treat a successful deployment, a green mocked test, or removal of an error message as proof that portfolio creation works.
- Use mocks for deterministic failure coverage, but require actual fork execution for launch, funding, minting, redemption, trading, nesting, and claims covered by the completion criteria.
- Keep unsupported actions unavailable with a specific reason. Do not silently change a requested funding mode, selected assets, allocation, or fee configuration to make a transaction pass.
- If progress needs an unavailable service/credential, an unresolved economic choice, or authority outside the local-fork scope, document the blocker and request the necessary input. Do not loop indefinitely on the same external failure.
- Finish only when the end-to-end completion checklist passes and no mock execution path remains reachable in the intended live flows.

## Implementation milestones

### 1. Reproducible fork and visual baseline

- [x] Record screenshots and behavior of the original H0/L2 screens before wiring changes.
- [x] Pin a fork block and verify Base ancestry, local chain ID, native V5 contracts, and all Fusion contract wiring.
- [x] Provide repeatable local setup/reset/deployment instructions; preserve previous manifests and distinguish fresh fork state from stale addresses.
- [x] Provide a dedicated development wallet with local gas and an explicit way to acquire required backing/settlement tokens on the fork.

Acceptance: a clean local setup produces valid infrastructure and a funded development account without any public-chain transaction.

### 2. Clanker catalog, eligibility, and Fusion tab

- [x] Fetch assets from all Base Clanker factories for discovery, search, and trending. Verify each row’s version and Base factory.
- [ ] Independently verify selected assets on the connected chain: deployed code, actual decimals, Clanker factory provenance, compatible transfer behavior, route availability, and active liquidity where swaps are needed.
- [ ] Explain tokens missing from the fork snapshot, unsupported quote pairs, missing liquidity, and funding modes available for each asset before launch review.
- [x] Discover Fusion portfolios from the configured Fusion factory's events and registry, not from token names or symbols. Validate token-to-vault relationships and deployment scope.
- [x] Add the L2 Fusion tab and include those tokens in All. Use real metadata and an empty state when no portfolios exist.
- [x] Deduplicate overlapping Clanker/Fusion results; preserve address-based selections, weights, and selected-token metadata across feeds and reloads.
- [x] Maintain independent feed/search cursors and caches, 50-row increments, a 100-row buffer, startup readiness, retries, and explicit source exhaustion. Test duplicate pages, repeated cursors, rapid searches, and tab switches.

Acceptance: the picker supports backing from all Base Clanker launch versions and mixed-version baskets. Newly registered Fusion tokens appear in L2 and can join the same basket. Every new portfolio launches through the V5 tax-token factory.

### 3. Real wallet and runtime boundary

- [x] Replace demo wallet connection, balances, and signing with the existing live wallet/runtime services.
- [x] Bind reads, drafts, pending plans, and transaction history to chain, factory, and account.
- [x] Invalidate prepared actions on account/network changes. Provide network switching for the configured local chain.
- [x] Keep public API market figures separate from block-bound on-chain values and executable quotes.

Acceptance: balances agree with fork reads; changing accounts/networks cannot submit a stale plan. No simulated transaction handler is used by live controls.

### 4. First real portfolio launch — primary hot path

- [x] Translate the original form into the existing live `LaunchDraft` model.
- [ ] Convert initial weights and backing budget into exact amounts using each token's decimals and validated pricing/routes. Weights are initial targets, not automatic rebalancing promises.
- [ ] Support in-kind creation from assets already held and settlement-funded creation where validated routes exist. Explain route limitations without silently switching modes.
- [ ] Calculate basket backing, native launch fee, reserve-inventory acquisition, minimum creator allocation, allowances, gas, slippage, and total funding separately.
- [ ] Keep the original form layout and wire the supported V5 fee and reward settings. Disable finite tax duration and custom initial LP allocation with a short explanation. Show the actual holder reward token as read-only when rewards are enabled. Unsupported demo settings are outside the launch requirements.
- [ ] Finalize metadata/identity, prepare the native launch, and show the actual predicted vault/token and funding requirements in the existing review flow.
- [x] Execute bounded approvals separately; then refresh preparation and fully simulate before requesting the launch signature.
- [ ] Submit through the connected wallet, wait for the receipt, verify factory registration, constituent collateral, inventory, creator shares, and pool wiring, then refresh the UI.
- [ ] Recompute dividend eligibility warnings from real deployment supply and the actual launch draft.

Acceptance: select five eligible **V5** assets at 20% each, fund the wallet, and launch successfully on the fork. Check the exact LONG$/ABR/BNKR/EAT/CLANKER addresses first. If any asset fails eligibility, report its address and the reason, and propose a named replacement basket at the same weights for review. A rejected signature, insufficient funding, or failed simulation must not report creation success.

### 5. Discovery, portfolio details, and wallet refresh

- [x] Publish confirmed portfolios into H0's existing presentation and L2's Fusion feed using registry data.
- [x] Wire the existing detail and wallet screens to collateral, outstanding supply, inventory, balances, pending revenue, and recorded transactions.
- [x] Use live valuation where available; retain unknown values for missing coverage. Do not relabel liquidity as vault backing or assume settlement-token values are USD.
- [ ] Refresh after confirmation and recover correctly after page reload or fork reset.

Acceptance: the newly minted portfolio appears in H0, creator holdings, and L2 Fusion; all displayed state reconciles with its contracts.

### 6. Share issuance, redemption, and pool trading

- [x] Wire additional share minting and redemption in-kind and via settlement token where supported.
- [x] Verify whether the fork's native Clanker configuration and basket routes can use USDT directly. If the vault keeps a different settlement token, verify an atomic USDT conversion path before enabling the USDT controls.
- [x] Wire pool buy/sell quotes, allowances, slippage limits, simulation, and execution to the original controls.
- [ ] Verify rounding, inventory limits, exact-transfer accounting, insufficient balances, expired quotes, and route failures.
- [ ] Ensure in-kind redemption remains available independently of optional index/fee services where the contracts permit it.

Acceptance: a second local wallet deposits USDT to mint shares and redeems shares to receive USDT. Confirm both USDT balance changes, the share balance, collateral, and outstanding supply on the fork. Verify in-kind issuance and redemption and pool buy/sell separately.

### 7. Nested Fusion portfolios

- [x] Select portfolio A from the Fusion tab as a constituent of portfolio B, optionally mixed with ordinary V5 tokens.
- [x] Validate A's registered token, actual transfer behavior, decimals, and eligible funding/trading routes.
- [x] Prevent self-reference and cyclic dependencies; define a bounded depth for recursive valuation and handle incomplete underlying prices.
- [x] Define how rewards accrued by a parent vault holding a dividend-bearing child token are claimed/accounted for. The current parent vault cannot claim them. They remain in the child's tracker, outside parent backing and direct shareholder distributions.
- [ ] Test B's creation, issuance, valuation, redemption, and the effect of changes in A's backing. Clearly distinguish redeeming B into A shares from recursively redeeming A.

Acceptance: B launches with A shares as real backing. Redemption returns the correct constituent amounts, including A shares, and both vaults remain correctly backed.

### 8. Revenue, rewards, and treasury hot paths

- [x] Connect creator fee collection, escrow forwarding, holder reward balances, and claims.
- [x] Connect accumulation and retirement only when their independent V3 reference-pool/oracle requirements and cooldowns are satisfied.
- [x] Exercise claim and strategy operations with actual fork state or local activity generating the required state; do not represent mocked fee accrual as fork validation.

Acceptance: successful operations change the expected balances/accounting; unauthorized or unready operations fail with accurate explanations.

### 9. Recovery, persistence, and live-data completion

- [ ] Handle rejected signatures, replacement/cancellation, reverts, uncertain receipts, expired plans, stale quotes, account/network changes, and RPC/API failures.
- [x] Persist drafts and submitted transaction identifiers; revalidate asset metadata/routes and reconcile receipts after reload. Never restore serialized executable plans as trusted authorization.
- [ ] Audit all remaining mock entry points and visible mock statistics, balances, activity, charts, and notifications. Replace with real sources or explicit unavailable states without redesigning the interface.
- [ ] Verify responsiveness, repeated scrolling, cache reuse, and page loading on desktop and mobile.

## End-to-end completion checklist

- [ ] Original H0/L2 design preserved, with only the explicitly requested Fusion tab and necessary state/error behavior added.
- [ ] Every supported Clanker constituent is verified V5; every nested token is a verified Fusion portfolio token.
- [x] Actual portfolio launch on the local fork, with transaction hashes and independently verified balances/state.
- [x] Newly launched portfolio discoverable/selectable without manual configuration edits.
- [x] A second wallet successfully deposits USDT to mint shares and redeems shares for USDT, and can separately buy and sell shares in the pool.
- [x] A nested portfolio launches and redeems correctly.
- [x] Revenue/reward/treasury flows either meet their documented prerequisites and pass, or have explicitly resolved scope decisions; no hidden placeholder behavior.
- [ ] Error recovery and reload cases pass without false success or unintended duplicate submissions.
- [ ] Relevant unit, contract, integration, and browser tests pass, with evidence distinguishing mocks from fork execution.
- [x] No public-chain deployment or real-fund transaction performed. Production readiness is a separate review and deployment decision.

## Iteration log

### 2026-12-09 — Integrated local verification

- **Market lifecycle:** a second wallet bought/sold and deposited/redeemed USDT on the same real native market. This passed for both USDC-backed M6USDT and TESTING-backed LV5D, with eight exact approvals and eight confirmed calls. Both markets recovered their starting outstanding supply and inventory; rounding added one raw collateral unit to each. [Balances and exact receipts](../milestones/MILESTONE-6-USDT.md).
- **Nested disclosure:** browser checks verified the picker and vault explain that child shares are received in kind and that accrued native child dividends stay in the child tracker. Unknown underlying prices still produce unknown parent NAV.
- **Validation:** the isolated root validation run passed Solidity compilation, 63 contract tests, size checks, frontend suites, both chain integrations and production build. The latest working tree separately passed frontend typecheck and 46 tests, and the production preview at `http://127.0.0.1:3176` loaded real catalog results and the registered local market in mobile Chromium. The earlier shared build collided with the dev server's `.next` outputs, so production checks used isolated directories.
- **Open acceptance case:** use the exact original addresses if supplied, or run the approved [replacement basket](../milestones/MILESTONE-4-BASKET.md) through the original UI. The one-asset browser launch, separate five-token quote evidence, and true multi-leg USDT settlement do not establish the required five-token launch.

### 2026-12-09 — Successful accumulation and launch recovery

- **Accumulation:** real fork transaction `0x5b2fd8d86feba8e5a9ba52d979b43ca0af39feba5982a9272564fc45a2b24dfd` doubled a parent vault's recorded collateral from 1000 to 2000 lower-tax native V5 child shares while spending exactly `0.004070` USDC. The canonical V3 reference was initialized at the observed native spot and passed only after real liquidity and observation history. A repeat was rejected at 1799 seconds and simulated at 1800. [Guard, balances and receipts](../milestones/MILESTONE-8-FORK-EVIDENCE.md).
- **Drafts and receipts:** funding mode, reserve budget, minimum allocation, metadata and anti-snipe preference persist as scoped form inputs. No executable plan is persisted. Interrupted launch recovery rebuilt the verification context from actual factory calldata and matched registry, collateral, supply, inventory, creator shares and pool state at the receipt block. A real local launch recovered from pending to confirmed without a transaction. Missing RPC history remains pending or mined until it can be verified.

### 2026-12-09 — Detail action review and treasury follow-up

- **UI:** the original H0 detail keeps USDT deposit and withdrawal first, with basket, native pool, and revenue actions behind a secondary control. A 390 px browser run on two verified forks found every action, confirmed no horizontal overflow, and prepared an in-kind review. The Hardhat fixture exercised all four basket/pool operations through the real backend and executor.
- **Fork treasury:** both canonical fee-3000 reference pools passed the original guard once the real V3 pools had sufficient liquidity and observation history. Retirement spent `0.010000` USDC and returned `2429.642614698351880613` shares to inventory, tx `0x8f64d44d8d1ff75728bfe8ce4da1badede7ac1b3ba0d39795d5b8e7043eec5ce`. At 1799 seconds the next retirement still blocked. At 1800 it simulated successfully. TESTING accumulation failed correctly because the real cost of 446 raw USDC exceeded the guard cap of 408 under the constituent's 10% buy tax.
- **Child dividends:** a real buy created `0.012310` USDC payable to the parent. The native tracker rejected an unrelated caller and the parent has no claim path. `syncRevenue` booked zero and the parent's recorded A shares did not change. Parent shareholders receive no direct distribution. [Nested evidence](../../../contracts/validation/nested-launch.md).

### 2026-12-09 — Original-browser USDT exchange and receipt recovery

- **Browser USDT:** mobile Chromium on a disposable Base fork clone used the original detail controls to approve 2 USDT and mint 20,000 shares, spending `0.200604` USDT. It then approved exactly the shares, reviewed a `0.198396` USDT minimum and received `0.200400` USDT. Both wallet balance changes and receipt-block snapshot refreshes passed. This was the USDC-only basket case. [Limits and reproduction](../milestones/MILESTONE-6-USDT.md).
- **Recovery:** the original UI now records hashes for pending approvals and transactions by deployment/account, reconciles receipts without signing on reload, and keeps a mined launch separate from a verified confirmed launch. A Chromium reload restored a scoped draft and reconciled a real fork receipt. Fixture tests cover missing and uncertain receipts, replacement/cancellation races and stale account/plan rejection. An offline replacement cannot be inferred from a hash alone.

### 2026-12-09 — Original L2 browser launch

- **Changes:** the original form prepares a live draft from explicit amounts and verified block-bound prices. The existing review separates basket backing, native inventory purchase, native fees and gas. It requires a new reviewed preparation and simulation after bounded approvals, checks launch postconditions at the receipt block, and refreshes H0 on confirmation.
- **Verification:** original L2 Chromium flow selected live `LV5D`, prepared one in-kind basket, made two bounded approvals, simulated and launched on cloned chain `31337` at local block `68001393`. Factory registration, backing, inventory, shares and pool matched, and the browser opened the confirmed `L2CHECK` H0 detail. Receipt `0xa0d0465878378d333cb03ee16949f2ff2b04b6a5ae3bf6bc4a343cd4555b7157`, vault `0x886008091BBF972046b527094FE815B2Bcd50FB1`, shares `0x7E11AD82219Ff1C42e9e0cBa742f3EDAA23dCCCC`.
- **Remaining:** five-token approval and original-form acceptance, including settlement-funded launch with the selected basket. The one-asset case used a reviewed on-chain pool as its in-kind pricing route.

### 2026-12-09 — Catalog paging and recursive holdings

- **Catalog checks:** Chromium verified 150-row preload, shared Clanker/All cache, 50-row increments preserving a 100-row buffer, exhaustion, duplicate-only pages, repeated-cursor recovery, rapid searches and tab switches. Repeated cursors now reject their page before mutating the cache. Catalog cases used fixture responses.
- **Valuation checks:** the backend resolves at most four registered constituent edges per root in one verified snapshot. Cycles, unavailable marks, zero supply and incomplete backing leave NAV unknown. The focused valuation fixture changed A's backing across two blocks and confirmed that B's backing changed even though its A holdings and pool price did not. This is separate from the real fork issue/redemption evidence.

### 2026-12-09 — Native revenue, rewards and treasury prerequisites

- **Real operations:** a native pool buy and sell increased escrow debt. Collection cleared the debt and forwarding paid the creator exactly `0.261772` USDC. A local launch with dividends enabled subsequently paid verified claims of `0.049772` and `0.006113` USDC to two wallets. A separate ETH forwarding path also reconciled.
- **Blocked operations:** funded accumulation and retirement both reported missing fee-3000 V3 reference pools during preparation. Successful strategy execution remains open. [Fork operations and receipt ledger](../milestones/MILESTONE-8-FORK-EVIDENCE.md).

### 2026-12-09 — USDT live backend round trip

- **Fork evidence:** the live backend prepared, approved, simulated and executed both USDT actions on a dedicated fork of Base block `68001374`. Mint transaction `0xe9804e5cc417d90619f92158ac0461a765032987e168950196d0891e82e2dcd1` spent `0.200604` USDT for 20,000 shares. Redeem transaction `0xfd43f7619ebf2f682062f7487d15f4430839baf46ae365a14446501a81bfc629` paid `0.200400` USDT. The prepared actions bound approvals to the configured router and verified the underlying venue before execution.
- **Remaining:** verify the original-browser review and confirmation flow with that deployed router, then repeat with real basket routes.

### 2026-12-09 — Original UI wallet runtime

- **Changes:** the original entry point loads the deployment and verified live backend. Wallet signing, snapshots, drafts and history share a chain/factory/account scope, with a signer guard when wallet context changes. Unwired controls report unavailable.
- **Checks:** local-fork Chromium verified the configured factory, exact ETH and USDC balances, account and network changes, draft/history isolation, and recovery from missing configuration. The browser run did not sign. The frontend chain integrations cover stale account, plan and expiry rejection. The original RPC on port 8545 timed out, so browser verification used a temporary frontend pointed at the responsive fork on port 18547.

### 2026-12-09 — Nested backing on the Base fork

- **Result:** portfolio B launched backed by 1,000,000 real shares of portfolio A. After issuance, B redeemed into the exact pro-rata A shares. Both vaults reconciled recorded backing and inventory with token balances and custody.
- **Evidence:** B launch `0x56a38c213a2916234689eaff7913bae82e9809499d1d44dea39bd98cba7f5a82`, issue `0x5e9014cf050b4dc48e3a810fc27a65b777a36e5b17d051c295f5f0a658203e08`, and redemption `0xc9ca360bea0dd569b08eeb477c8b3533b273dbfd0eca244f57fd0becdc092f92` on the isolated fork. [Accounting and reproduction](../../../contracts/validation/nested-launch.md).
- **Remaining:** recursive valuation, later changes to A's backing, and positive dividend accounting. A had no native tracker in this run, so there is no evidence of a child dividend payout.

### 2026-12-09 — Live H0 portfolio presentation

- **Changes:** registry portfolios are presented in the existing H0 list/grid and holdings, and detail shows verified backing, outstanding shares, inventory, wallet shares and pending revenue. Token amounts retain their decimals. Incomplete valuations and missing market history display as unknown.
- **Checks:** TypeScript and frontend tests passed. A registration-to-refresh integration fixture confirmed lookup and creator balances against the local contracts. This fixture uses a mocked native launch; the browser/Fusion picker separately found the actual native fork portfolio.
- **Remaining:** wire the original detail action area to reviewed live transactions and verify the full original UI flow after real wallet confirmation.

### 2026-12-09 — Atomic USDT conversion contract

- **Changes:** added `FusionUsdtRouter`, bound to the Fusion factory and the verified USDT/USDC V3 pool. Deposit caps gross USDT input and refunds excess as USDT. Redemption checks the requested minimum USDT payout. Both perform the conversions and vault action atomically.
- **Verification:** [the fork test](../../../contracts/test/usdt-router-fork.js) used the real Base token and pool contracts at pin `68001374`. A second wallet spent `0.200604` USDT to mint 20,000 shares, then redeemed them for `0.200400` USDT in a native Clanker-launched USDC-backed test vault. Both swaps and the wallet, collateral, supply and allowance deltas were verified. The existing 63 contract tests passed.
- **Remaining:** configure and verify the router for the app's local deployment. Wire preparation and original UI controls, then repeat on a portfolio with actual basket routes.

### 2026-12-09 — Fusion picker and combined feed

- **Changes:** the original L2 picker uses the live runtime's verified factory snapshot for Fusion rows and the deduplicated All feed. Selected metadata and weights remain scoped to the draft through tab changes, search and reload.
- **Browser verification:** at 390 px, the new `fusion-picker.browser.mjs` test found the real `LV5D` portfolio from the local factory, deduplicated a Clanker result for the same address, and preserved a mixed 50/50 selection. Injected fault responses verified the empty state and rejection of a forged `vaultOf` result. Clanker responses were browser fixtures; registry reads used the real fork.

### 2026-12-09 — On-chain constituent verification

- **Changes:** live Clanker launch preparation now checks code and decimals, verifies native V5 provenance or the configured Fusion factory's funded token/vault registration, and checks executor approval and active liquidity for every quote route. In-kind validation does not require a usable quote pool.
- **Fork checks:** AX1 verified with an active USDC route. KELD and REVVY verified as V5 with 18 decimals but lack direct USDC routes. An address with no code and USDC itself were rejected as constituents. Exact transfer behavior still requires funded simulation for the chosen basket.
- **Regression checks:** frontend typecheck, 33 frontend tests and both local launch integrations passed. Native fixtures in those suites are distinct from the real single-asset diagnostic.

### 2026-12-09 — Real single-asset native launch diagnostic

- **Verification:** on isolated chain `31337` forked at Base block `68001374`, approved 10 TESTING in-kind and 10 USDC for the native launch purchase. The production factory call simulated at local block `68001384` and mined at `68001385`, status `1`, transaction `0x5bc7a08a82d166a62d55d7046888591049d133562fc98b2109ec6b5b2593732c`.
- **State:** factory registered vault `0xCC0D42c1e8AFB83aEC81eAce3D94E565228C5657` and native V5 share token `0xE0974D1a108128ad467c58327972FF44Bd3CcCcc`. Predicted addresses, 10 TESTING backing, creator shares, outstanding supply, one share of unissued inventory and native USDC pool wiring reconciled.
- **Scope:** use [the diagnostic script](../../../tests/fork/contracts/diagnose-native-launch.cjs) to reproduce on a fresh fork. The signer was an unlocked default Anvil account with inherited EIP-7702 delegation. This run proves the native path for one asset independently of the browser. The original-form five-token launch acceptance remains open.

### 2026-12-09 — Five-token acceptance basket review

- **Finding:** the original five ticker symbols have no recorded contract addresses, and the public index contains duplicate symbols across versions. The selected contracts cannot be inferred from those symbols.
- **Evidence:** [replacement proposal](../milestones/MILESTONE-4-BASKET.md) lists five exact addresses whose V5 provenance, active USDC liquidity, and small exact-output quotes were checked at the pinned Base block hash. The local RPC timed out after deployment wiring verification, so these token and pool reads came from a public read-only RPC at the same block hash.
- **Result:** replacement is pending user review. No replacement was selected or launched. Other launch diagnostics and implementation cases can proceed independently.

### 2026-12-09 — Reproducible Base fork and funding

- **Changes and checks:** pinned Base block `68001374`, checked its hash against Base chain `8453`, verified native V5 and Fusion wiring, and rejected a stale manifest on a reset and an attempt to overwrite an existing manifest. The README documents the pinned setup, separate manifests and fork-only funding.
- **Clean deployment:** local chain `31337`, blocks `68001375`–`68001380`. Factory `0x14156Af971c2C5F693342367daf34d2E6c67fB67`, deployment tx `0x6c22f8d604e1f7134272b1ef1eabf925996d5471109661c3bc279dd3435ef199`.
- **Wallet funding:** independent checks found 10,000 local ETH and exact transfers of 10,000 USDC (`0x39c9a983fad4e7f33ade88adb16ba044f7c06c69e008af888347f1451de7d102`) and 10,000 TE (`0x1bb5c8242f62b50de7a089e9b64cba48af6fc2af820f5e6ef046824a6d286184`) in the dedicated development wallet. The previous fork and browser manifest were preserved.

### 2026-12-09 — Original H0/L2 browser baseline

- **Evidence:** desktop and mobile screenshots, capture script and behavior notes in [the UI baseline](../../../frontend/docs/ui-baseline/README.md), captured from commit `7db961c` with deterministic catalog rows and the original demo runtime.
- **Checks:** original discovery and favorites, picker tabs/columns, search, selection and weight persistence across tabs and reload. The 390 px picker already clips its trailing tab in the original layout.

### 2026-12-09 — All Base Clanker generations as collateral

- Expanded recent launches, Trending, search, and basket selection to all documented Base Clanker deployments. V2 through V3.1 use factory position records. V0 and V1 use the token creation event in the canonical launch receipt. Registered pool prices can size and value in-kind backing, including WETH pairs priced through USDC/WETH.
- On an isolated Base fork, the original launch flow issued a V5 share backed by BNKR and CLANKER at 50% each. At block `68001388`, the launch receipt, V5 factory registration, and vault balances matched the review. The vault held `286670109934028456238` raw BNKR and `6144063854866701` raw CLANKER. The post-launch read valued each side at `49999` raw USDC.
- Local transaction `0x8e96ff09e491ac3438ea403b295e944ed27f1f34ab3d3658944c1bcac35539ea`, vault `0xD312bEbaD366D24343Db147E881d1f863323F269`, V5 share `0x4b6472C7AfaE406F8A2C7939A1c86f50137fCCcC`. This was a separate compatibility test from the five-token acceptance basket.

### 2026-12-09 — Mixed-version discovery and V5 issuance

- The Base catalog fetches and labels V4 and V5 assets. The basket accepts verified constituents from either version, subject to funding and route checks. Portfolio issuance uses the existing V5 tax-token adapter.
- Verified the live Trending table in Chromium with 15 V4 tokens and seven V5 tokens. Browser tests also cover selection and search. The counts reflect the feed at verification time.

### 2026-12-09 — V5 catalog filter

- **Changes:** use `type=tax` across token discovery, text/address search and enrichment. Require Base chain, `clanker_tax` response type and the documented Base V5 factory address. Keep the upstream cursor when a page contains only excluded rows.
- **Verification:** checked Clanker's public token API and deployed-contract documentation. A live filtered request returned two pages of V5 trending tokens. Recent and exact V5 results worked, and an exact lookup of a known V3.1 token returned no rows. Frontend tests passed 32/32 and TypeScript passed.
- **Remaining:** index metadata is a discovery signal. Connected-chain eligibility, registry discovery in the original UI and paging behavior across the combined feeds still require end-to-end verification.

### 2026-12-09 — USDT route feasibility

- **Acceptance case:** identify the settlement boundary for the required USDT deposit and withdrawal.
- **Fork evidence:** chain `31337`, Base fork block `68001374`. Native `quoteConfig` at the existing fork state registers six-decimal USDC and does not register Base USDT (`0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2`). The Uniswap V3 factory returns pool `0xD56da2B74bA826f19015E6B7Dd9Dae1903E85DA1` for the pair at fee `100`. The pool reports active liquidity of `218800627073777` in the same fork state.
- **Result:** retain native USDC settlement for now and evaluate an atomic conversion at the USDT deposit and withdrawal boundary. These reads establish a route candidate; no swap or vault action was executed.
- **Next action:** verify settlement conversion against both wallet and vault balance changes, including exact spend caps, minimum payout and rollback on a failed leg.

For each iteration append:

```text
Iteration / date:
Milestone and acceptance case:
Changes:
Verification and evidence (include chain/block/transaction where relevant):
Result:
Remaining failure or decision:
Next action:
```

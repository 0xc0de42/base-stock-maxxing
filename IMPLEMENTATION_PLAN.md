# Fusion V5 implementation plan — Ralph Wiggum loop

Status: planned; implementation loop has not started.
Branch: `feat/clanckr`
Target: a fully working application on a local fork of Base mainnet.

## Product requirements

- Preserve the original H0 and L2 layout, styling, columns, navigation, and interaction patterns. Connect their data and actions; do not replace the UI with the separate live interface.
- Support **Clanker V5 only**. Do not expand routing or launch support to legacy Clanker versions in this plan.
- Create tokenized portfolios backed by eligible Clanker V5 tokens, registered Fusion portfolio tokens, or a mixture of both.
- Portfolio deposits use USDT to mint shares, and withdrawals redeem shares for USDT. Show the maximum USDT spend or minimum USDT payout before signing. Where a verified route is unavailable, explain why the USDT action is unavailable.
- Add a **Fusion** tab alongside the existing L2 tabs. It lists registered Fusion portfolio tokens for selection as constituents of a new portfolio. Show the tab even when empty, so the feature is discoverable.
- Keep selected assets and weights when switching tabs or searching.
- All is the combined eligible catalog: Clanker V5 assets plus registered Fusion tokens, deduplicated by chain and token address. Until Fusion tokens exist, All and Clanckr contain the same assets. Clanckr lists recent V5 launches; Trending lists V5 trending candidates; Fusion lists registered portfolio tokens.
- Trending counts are dynamic. Do not hard-code the previously observed 38: that number included the earlier, unfiltered feed.
- Use 50-asset UI loading increments and maintain at least 100 assets ahead where the source has enough results. Preload up to 150 per feed before dismissing the main loader, stopping at source exhaustion. Share underlying data and requests across All/Clanckr/Fusion.
- Public catalog inclusion is discovery, not proof of eligibility or permission to execute a trade.

## Current state and gaps

- The local Base fork and six deployed Fusion infrastructure contracts were verified earlier in this session. Revalidate them before use; processes and fork state are ephemeral.
- Catalog browsing, search, buffering, and H0 token presentation are connected to Clanker's public API. The catalog is not yet restricted to V5 throughout.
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

- [ ] Record screenshots and behavior of the original H0/L2 screens before wiring changes.
- [ ] Pin a fork block and verify Base ancestry, local chain ID, native V5 contracts, and all Fusion contract wiring.
- [ ] Provide repeatable local setup/reset/deployment instructions; preserve previous manifests and distinguish fresh fork state from stale addresses.
- [ ] Provide a dedicated development wallet with local gas and an explicit way to acquire required backing/settlement tokens on the fork.

Acceptance: a clean local setup produces valid infrastructure and a funded development account without any public-chain transaction.

### 2. V5 catalog, eligibility, and Fusion tab

- [ ] Restrict Clanker discovery/search/trending requests to V5 using the documented API filter (`type=tax`), and verify the returned token version. Confirm this filter and trending combination against the current API before implementation.
- [ ] Independently verify selected assets on the connected chain: deployed code, actual decimals, V5 provenance, compatible transfer behavior, route availability, and active liquidity where swaps are needed.
- [ ] Explain tokens missing from the fork snapshot, unsupported quote pairs, missing liquidity, and funding modes available for each asset before launch review.
- [ ] Discover Fusion portfolios from the configured Fusion factory's events and registry, not from token names or symbols. Validate token-to-vault relationships and deployment scope.
- [ ] Add the L2 Fusion tab and include those tokens in All. Use real metadata and an empty state when no portfolios exist.
- [ ] Deduplicate overlapping Clanker/Fusion results; preserve address-based selections, weights, and selected-token metadata across feeds and reloads.
- [ ] Maintain independent feed/search cursors and caches, 50-row increments, a 100-row buffer, startup readiness, retries, and explicit source exhaustion. Test duplicate pages, repeated cursors, rapid searches, and tab switches.

Acceptance: V3/V4 tokens cannot enter the supported launch path; a newly registered Fusion token appears in L2 without editing configuration and can be selected alongside V5 assets.

### 3. Real wallet and runtime boundary

- [ ] Replace demo wallet connection, balances, and signing with the existing live wallet/runtime services.
- [ ] Bind reads, drafts, pending plans, and transaction history to chain, factory, and account.
- [ ] Invalidate prepared actions on account/network changes. Provide network switching for the configured local chain.
- [ ] Keep public API market figures separate from block-bound on-chain values and executable quotes.

Acceptance: balances agree with fork reads; changing accounts/networks cannot submit a stale plan. No simulated transaction handler is used by live controls.

### 4. First real portfolio launch — primary hot path

- [ ] Translate the original form into the existing live `LaunchDraft` model.
- [ ] Convert initial weights and backing budget into exact amounts using each token's decimals and validated pricing/routes. Weights are initial targets, not automatic rebalancing promises.
- [ ] Support in-kind creation from assets already held and settlement-funded creation where validated routes exist. Explain route limitations without silently switching modes.
- [ ] Calculate basket backing, native launch fee, reserve-inventory acquisition, minimum creator allocation, allowances, gas, slippage, and total funding separately.
- [ ] Keep the original form layout and wire the supported V5 fee and reward settings. Disable finite tax duration and custom initial LP allocation with a short explanation. Show the actual holder reward token as read-only when rewards are enabled. Unsupported demo settings are outside the launch requirements.
- [ ] Finalize metadata/identity, prepare the native launch, and show the actual predicted vault/token and funding requirements in the existing review flow.
- [ ] Execute bounded approvals separately; then refresh preparation and fully simulate before requesting the launch signature.
- [ ] Submit through the connected wallet, wait for the receipt, verify factory registration, constituent collateral, inventory, creator shares, and pool wiring, then refresh the UI.
- [ ] Recompute dividend eligibility warnings from real deployment supply and the actual launch draft.

Acceptance: select five eligible **V5** assets at 20% each, fund the wallet, and launch successfully on the fork. Check the exact LONG$/ABR/BNKR/EAT/CLANKER addresses first. If any asset fails eligibility, report its address and the reason, and propose a named replacement basket at the same weights for review. A rejected signature, insufficient funding, or failed simulation must not report creation success.

### 5. Discovery, portfolio details, and wallet refresh

- [ ] Publish confirmed portfolios into H0's existing presentation and L2's Fusion feed using registry data.
- [ ] Wire the existing detail and wallet screens to collateral, outstanding supply, inventory, balances, pending revenue, and recorded transactions.
- [ ] Use live valuation where available; retain unknown values for missing coverage. Do not relabel liquidity as vault backing or assume settlement-token values are USD.
- [ ] Refresh after confirmation and recover correctly after page reload or fork reset.

Acceptance: the newly minted portfolio appears in H0, creator holdings, and L2 Fusion; all displayed state reconciles with its contracts.

### 6. Share issuance, redemption, and pool trading

- [ ] Wire additional share minting and redemption in-kind and via settlement token where supported.
- [ ] Verify whether the fork's native Clanker configuration and basket routes can use USDT directly. If the vault keeps a different settlement token, verify an atomic USDT conversion path before enabling the USDT controls.
- [ ] Wire pool buy/sell quotes, allowances, slippage limits, simulation, and execution to the original controls.
- [ ] Verify rounding, inventory limits, exact-transfer accounting, insufficient balances, expired quotes, and route failures.
- [ ] Ensure in-kind redemption remains available independently of optional index/fee services where the contracts permit it.

Acceptance: a second local wallet deposits USDT to mint shares and redeems shares to receive USDT. Confirm both USDT balance changes, the share balance, collateral, and outstanding supply on the fork. Verify in-kind issuance and redemption and pool buy/sell separately.

### 7. Nested Fusion portfolios

- [ ] Select portfolio A from the Fusion tab as a constituent of portfolio B, optionally mixed with ordinary V5 tokens.
- [ ] Validate A's registered token, actual transfer behavior, decimals, and eligible funding/trading routes.
- [ ] Prevent self-reference and cyclic dependencies; define a bounded depth for recursive valuation and handle incomplete underlying prices.
- [ ] Define how rewards accrued by a parent vault holding a dividend-bearing child token are claimed/accounted for. Do not promise distribution if no contract path supports it.
- [ ] Test B's creation, issuance, valuation, redemption, and the effect of changes in A's backing. Clearly distinguish redeeming B into A shares from recursively redeeming A.

Acceptance: B launches with A shares as real backing. Redemption returns the correct constituent amounts, including A shares, and both vaults remain correctly backed.

### 8. Revenue, rewards, and treasury hot paths

- [ ] Connect creator fee collection, escrow forwarding, holder reward balances, and claims.
- [ ] Connect accumulation and retirement only when their independent V3 reference-pool/oracle requirements and cooldowns are satisfied.
- [ ] Exercise claim and strategy operations with actual fork state or local activity generating the required state; do not represent mocked fee accrual as fork validation.

Acceptance: successful operations change the expected balances/accounting; unauthorized or unready operations fail with accurate explanations.

### 9. Recovery, persistence, and live-data completion

- [ ] Handle rejected signatures, replacement/cancellation, reverts, uncertain receipts, expired plans, stale quotes, account/network changes, and RPC/API failures.
- [ ] Persist drafts and submitted transaction identifiers; revalidate asset metadata/routes and reconcile receipts after reload. Never restore serialized executable plans as trusted authorization.
- [ ] Audit all remaining mock entry points and visible mock statistics, balances, activity, charts, and notifications. Replace with real sources or explicit unavailable states without redesigning the interface.
- [ ] Verify responsiveness, repeated scrolling, cache reuse, and page loading on desktop and mobile.

## End-to-end completion checklist

- [ ] Original H0/L2 design preserved, with only the explicitly requested Fusion tab and necessary state/error behavior added.
- [ ] Every supported Clanker constituent is verified V5; every nested token is a verified Fusion portfolio token.
- [ ] Actual portfolio launch on the local fork, with transaction hashes and independently verified balances/state.
- [ ] Newly launched portfolio discoverable/selectable without manual configuration edits.
- [ ] A second wallet successfully deposits USDT to mint shares and redeems shares for USDT, and can separately buy and sell shares in the pool.
- [ ] A nested portfolio launches and redeems correctly.
- [ ] Revenue/reward/treasury flows either meet their documented prerequisites and pass, or have explicitly resolved scope decisions; no hidden placeholder behavior.
- [ ] Error recovery and reload cases pass without false success or unintended duplicate submissions.
- [ ] Relevant unit, contract, integration, and browser tests pass, with evidence distinguishing mocks from fork execution.
- [ ] No public-chain deployment or real-fund transaction performed. Production readiness is a separate review and deployment decision.

## Iteration log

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

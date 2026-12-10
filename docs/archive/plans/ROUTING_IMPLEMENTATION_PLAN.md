> Archived historical record; commands and local evidence paths describe that
> session, not current entrypoints. See [documentation](../../README.md) and
> [open work](../../OPEN-WORK.md). Raw test-results links may be unavailable.

# USDC basket routing implementation

## Outcome

Users fund portfolios with USDC. Eligible basket assets may use a direct pool or one intermediate WETH hop. A basket can contain both V3 and V4 routes. Every creation purchases exact collateral amounts and completes the native launch atomically within the approved total USDC cap.

## Architecture

Use an explicit versioned execution route with a protocol discriminator. V3 routes carry token addresses and fee tiers. V4 routes carry pool keys. Each route uses one protocol, with a maximum of two swaps for newly discovered basket routes. Existing V4 routes retain their supported behavior.

The existing factory and vault lifecycle already handle exact collateral acquisition, refunds and bounded approvals. Extend that lifecycle with typed routes stored by the vault and reused for deposits, redemptions and strategies. Preserve the legacy V4 entry points. Mark new deployments with execution version 2, and treat an absent version as the legacy deployment.

Use the canonical Base V3 router for typed exact-input and exact-output calls, matching the repository's existing V3 integration. Keep routing and quotation local to the pinned RPC. Universal Router remains an alternative for future mixed-protocol paths. Its command interface would require additional validation and Permit2 integration without removing the need for vault route storage.

## Fresh-context implementation loop

Each task runs in its own agent context. Implement, run focused checks, inspect the first failure, correct it and repeat until the task's acceptance checks pass. Integrate dependent tasks in order and replay the end-to-end flow after integration.

1. **Contracts and compatibility.** Add typed route execution and versioned factory/vault entry points. Validate canonical pools, path continuity, deadlines and route bounds. Enforce balance deltas, clear temporary approvals and refund only the current caller's funds. Test V3 direct/two-swap purchases, reverse redemption, mixed baskets, slippage rollback and existing V4 callers.
2. **Deployment and typed clients.** Export the new ABIs and version marker. Add TypeScript route unions, serializers and capability checks. Legacy deployments must continue to use their existing methods. Deploy a separate disposable fork fixture for the new contracts.
3. **Discovery, quotes and valuation.** Discover canonical V3 USDC and WETH pools at one block, inspect active liquidity, quote the actual requested amounts and select a viable route deterministically. Preserve V4 discovery. Bind quotes to block, account, deployment and amounts. Handle unavailable routes explicitly and value stored typed routes correctly.
4. **Launch UI integration.** Check route eligibility during asset selection, display unavailable reasons, and carry the selected route through USDC launch preparation, approvals and execution. Show total funding limits. Preserve the flat configuration summary and final launch action.
5. **Fork acceptance and recovery.** Launch a portfolio containing NOICE via WETH and a direct-USDC V4 constituent. Reconcile collateral, creator shares, actual USDC spend and refunds. Exercise deposit and redemption, price movement beyond limits, unavailable route, wallet changes and legacy portfolio reads. Verify reverted attempts leave no new market or partial collateral purchase. Save receipts, block hashes and summary evidence.

## Completion

Require contract tests, strict TypeScript checks, relevant frontend tests, a production build and the actual pinned-fork lifecycle evidence. Report verified paths and any unsupported assets explicitly. New addresses and manifests belong to a separate demo deployment until integration is verified.

## Task 1 evidence

Implemented the explicit V3/V4 route ABI, `FusionExecutor`, versioned creation and vault route storage while retaining legacy entry points. The vault reuses committed routes for quote deposits, reverse quote redemptions and accumulation. V3 accepts direct paths and two swaps through WETH, validates canonical factory pools and enforces exact balance changes and cleared approvals. `exactInputReverseV3` encodes the reverse of the stored forward path in the executor, keeping vault runtime below the deployment limit.

Validation: `npm --prefix contracts test` passed 73 tests, with one existing optional fork test skipped. Ten typed-route cases cover both V3 path lengths, reversed fees, refunds and donated balances, rejected paths, expiry, slippage rollback, dishonest output, legacy V4 execution, mixed-basket creation/deposit/redemption and accumulation. V3 unit tests use a controlled router; canonical Base router execution remains task 5's fork acceptance. `npm --prefix contracts run check:size` passed: FusionVault 24,146 bytes and FusionExecutor 14,754 bytes (24,576-byte runtime limit).

## Tasks 2–4 evidence

Implemented strict TypeScript V3/V4 route unions and boundary validation, versioned native launch planning and calldata, stored-route loading, valuation and receipt recovery. V3 discovery checks canonical direct and WETH pools at a pinned block; execution quotes select the cheapest successful V3 candidate. V4 collateral uses the canonical V4 exact-output quoter. The combined quote plus slippage bounds basket spending; full funded transaction simulation checks combined execution before signing.

Local deployment supports `--typed-routes`; the public unsigned deployment planner supports `executionVersion: 2`, and the deployment importer preserves that marker. A disposable Base fork deployment was verified at RPC port 21876 with its app at port 3276. Existing demo manifests were preserved. A temporary-directory import check confirmed the version marker survives import.

The picker checks selected assets before advancing, displays route status or the reason an asset is unavailable, and bounds concurrent assessments. Browser verification showed NOICE's USDC → WETH → asset route, blocked an address without token code, and restored navigation after removal. The flat configuration review and bottom-right action remain intact.

Fresh-context review found an empty typed V4 route suppressing existing in-kind asset valuation. Fixed the registered-price fallback and added regression coverage. Final `npm --prefix frontend run validate` passed strict TypeScript checks, 86 tests (one optional skip), and a production build. Evidence: `test-results/typed-routing/frontend-validate.log` and `picker.png`.

## Task 5 evidence

Canonical Base-fork acceptance passed at pinned block 68001374 using the real V3 router and V4 manager. The mixed basket launched with NOICE through USDC → WETH → NOICE (fees 100/10000) and TEST through V4. Receipt recovery checked stored routes and initial collateral. An exact-output deposit minted 100,000 shares for 1,015 raw USDC units; reverse-route redemption returned 991 raw USDC units. Executor/factory balances and internal allowances were zero after each completed action.

A mixed launch with a deliberately insufficient basket cap mined a revert: creator USDC was unchanged, the predicted vault was absent and unregistered, and no collateral, intermediary tokens or internal approvals remained. An impossible redemption minimum also mined a revert with all wallet and collateral balances unchanged. A changed wallet account was rejected before execution. A separate legacy `createVaultWithQuote` V4 launch and receipt recovery passed against the new contracts using a manifest without the version marker.

The acceptance driver restores its snapshot. A separate local-only demo driver then left a funded mixed portfolio visible at http://127.0.0.1:3276, token `0x653c1a1D4883D23bA91b9A0eEf5b112552bEcCCC`. Evidence and reproducible commands are in `test-results/typed-routing/README.md`; `result.json` records acceptance transactions, `live-demo.json` records the persistent demo, and `source-sha256.json` identifies the tested dirty-worktree sources beyond the Git revision. This completes the five-task implementation/verification loop. Native-ETH and mixed V3/V4 legs within a single asset path remain outside this plan.

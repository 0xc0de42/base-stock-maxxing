> Archived historical record; commands and local evidence paths describe that
> session, not current entrypoints. See [documentation](../../README.md) and
> [open work](../../OPEN-WORK.md). Raw test-results links may be unavailable.

# Portfolio images, Bankr asset availability and tokenomics

## Goal

Restore portfolio images on H0, explain and resolve unavailable Bankr constituents, and establish comparable economic tests for Clanker and Bankr. An ordinary portfolio budget must produce understandable spending and ownership.

The selected deposit-index implementation is now the default for new portfolios. Preserve user-created native portfolios and record unmet acceptance gates explicitly.

## Candidate status — 10 December 2026

- [x] New portfolios use deposit-index shares; legacy native registrations remain available.
- [x] Fresh normal-UI 850-USDC creation gives the creator all initial shares; first and repeated 100-USDC row buys and USDC redemption pass on that same mixed NOICE/PINKY portfolio.
- [x] Uploaded index image survives reload; metadata propagation and failure fallback have browser coverage.
- [x] GMONKEY is explicitly unavailable at the original snapshot; RPC errors are distinguished and recover through refresh.
- [x] Root validation passes, and all 121 frontend app/source files match the running candidate.
- [ ] Authentic TST image recovery: the published metadata gateway remains unavailable; controlled image responses are not proof of the original image.
- [x] Later GMONKEY fixture verified at Base 68448736 with matching index deployments and USDC-funded wallets. Its registered Bankr V4 pool is WETH-quoted; the current index has no supported USDC route. Mixed 850/100/10/1 USDC creation attempts stop before execution, and the picker gives actionable route feedback. This is verified unsupported-route coverage, not successful GMONKEY creation (see `case11-later-gmonkey`).
- [x] Twenty fresh legacy treasury/reward/strategy/nested/mixed regressions pass across both venues; index cap and minimum rollback checks pass.
- [x] The nine remaining applicable legacy gaps pass: Bankr M1/I1/I2/I3/X1/X2/X3 and both M3 history cases. The 50 applicable IDs have evidence from case12 (9), case11 (20), case9 (4), and historical-only passes (17). Sixteen native-wizard cases are superseded for new portfolios; this is not a fresh 50-pass or complete 66-pass claim.
- [ ] Gas target: 2/32 selected-index comparisons meet the proposed 15% tolerance, 30 fail, and none save execution gas. No all-in cost saving established.

Evidence: [iterations 8–12](../../../test-results/portfolio-fixes/20261210-preserve-reproduce/iterations.md) and [matrix accounting](../../../test-results/portfolio-fixes/20261210-preserve-reproduce/case11-matrix-accounting.md). The new selected architecture fixes capped initial ownership; historical native allocation and gas failures remain historical failures, not passing index cases.

## Confirmed product decisions

- New portfolios use deposit-index vault shares. The creator receives 100% of initial redeemable backing, and Quick Buy adds proportional backing and issues shares. Clanker and Bankr remain supported basket constituent sources. Existing native portfolios retain their registered identity and supported operations.
- The creator sets a hard USDC spending limit. For an 850-USDC creation, basket purchases, reserve acquisition, swaps and protocol fees together must fit within 850 USDC. Quote the expected debit and maximum before approval and return unused USDC. Show network gas separately in ETH.
- The funding creator owns 100% of the initial redeemable backing immediately after creation. Verify this against every outstanding share, including any held by a pool. A native launch configuration that allocates a claim on that backing to another address fails this requirement.
- Quick Buy on an existing vault takes a preset USDC budget from the market row. The vault uses the buyer's funds to add proportional basket backing and issues the corresponding shares to the buyer. This must work for the first buyer while the creator holds every outstanding share. It requires neither a selling holder nor a market for the vault share.

## Findings from inspection

### H0 images

The H0 table and ticker in frontend/src/fusion/FusionView.tsx call h0Rows with an empty catalog array. In frontend/src/fusion/live/h0.ts, logoURI comes exclusively from that array's enrichment. This leaves no image source through the current path. The metadata publication endpoint accepts an image URI, but the confirmed portfolio metadata needs a complete path to H0 rendering.

Catalog enrichment also checks chain identity. Catalog assets use Base chain ID 8453 while development forks use 31337. Any origin mapping needs to be explicit and bound to the verified fork.

The affected portfolio is Clanker TST on local chain 31337, token `0x65ed6974Fd3DCf758b9e992cce0F8f2c4534CCcc`. Its creation transaction is `0x4105bbb6a21c4dd4fb6f5f670481c1d73e449a742e1bfc54fc8a558d820d5162`. Its on-chain metadata URI is `ipfs://bafkreihqi2d75krnm4h4w2b533nxlf3akrfzxjcamnoku2k734pd3q3t7e`. Resolve the image field and verify its rendered pixels during replay. Use the existing app on port 3000 and restart that frontend in place when applying changes. Preserve its fork, deployments and TST receipt.

### GMONKEY

The Bankr picker reads the current public catalog. The constituent assessor reads bytecode at the selected snapshot and raises “Constituent token has no code” when it receives an empty result. The current fork starts at Base block 68,001,374. A catalog token deployed later would be unavailable there.

The app's Bankr catalog returned Green monkey (GMONKEY), Base address `0x49C3331f8a97F65dE26715e52DF1E1fdbab0Ba5E`, with catalog creation time 2026-12-10 04:47:43 UTC. The fork pin is dated 2026-12-09 04:30:50 UTC. A successful bytecode read at that block returned `0x`, confirming absence at the pin. Capture the block hash and deployment evidence in the reproducible fixture.

### Tokenomics

Existing native tests verify collateral, inventory, refunds, fees and accounting using configurable mock native purchase outputs. They cannot establish actual price impact or affordability.

The TST creation receipt records 850 outstanding shares and 3.003426054271667459 creator shares, approximately 0.353% ownership. The wallet paid 4,829,752,560.188926 USDC after its refund and the creation transaction used 6,145,394 gas. The one-billion-share configuration buys almost the entire supply into reserve. Keep this receipt as the baseline for the three-creator-share draft. The separate five-share quote experiment used different inputs.

Use the deposit index as a control. Its mixed-basket fork run spent 841.370654 USDC under an 850-USDC cap and allocated all initial shares to the depositor. The creation transaction used 1,721,708 gas, plus 55,449 gas for initial approval. Quote each native configuration independently. [Control receipts](../../../test-results/bankr-integration/index-mixed/result.json)

## Task 1 — Restore H0 images

1. Capture the affected portfolio's chain, factory, token, creation receipt, metadata URI and expected image. Inspect the metadata JSON and image response.
2. Resolve metadata for registered portfolios through the appropriate native getter or confirmed creation record, according to the deployed ABI. Reuse existing URI and metadata logic.
3. Carry verified image metadata through the registered market model into H0 rows and the ticker. Key caches by chain, factory, token and metadata identity, and handle supported metadata updates.
4. Support HTTPS and IPFS consistently. Bound fetch sizes and timeouts. Validate schemes and, for server-side fetching, destinations and redirects.
5. Keep a stable fallback during image failure. Scope any Base-fork mapping to verified fork identity.

### Acceptance

- Both native launch venues display the selected image on H0 after creation and after a fresh reload.
- HTTPS and IPFS images load successfully on desktop and mobile, verified by image responses and rendered pixels.
- Broken URLs, malformed metadata and gateway outages produce a usable fallback while markets remain accessible.
- Same-symbol tokens and unrelated chains cannot exchange images.
- The user's reported portfolio is included in the browser replay.

## Task 2 — Diagnose GMONKEY and make availability snapshot-aware

1. Record the exact selected address, catalog source, chain, observation time and deployment information.
2. Compare frontend and wallet block hashes. Read bytecode at the review snapshot and inspect deployment evidence through an archive when necessary.
3. Distinguish confirmed absence, network mismatch, read failure, invalid metadata and unsupported execution routes.
4. Surface availability during selection. Give a specific explanation such as “Unavailable on this fork snapshot,” disable progression for unavailable selections, and allow removal or refreshed eligibility checks.
5. If GMONKEY postdates the pin, prepare a separate reproducible fixture containing it. A newer pin requires matching deployments, funded local wallets and verification of both venues. Save the current fixture before changing it.
6. Recheck eligibility during review and before submission. Exercise supported historical Bankr constituents and mixed baskets on both launch venues.

### Acceptance

- GMONKEY's exact address has a documented, reproducible diagnosis.
- Supported pre-pin tokens progress. Post-pin tokens receive a specific explanation before approval.
- RPC outages show a retriable read error and recover when connectivity returns.
- A supported Bankr constituent completes mixed creation and share purchase on both venues.
- Frontend, wallet and fixture agree on the block identity used for signing.

## Task 3 — Shared smart-contract tokenomics unit suite

Create one parameterized suite with venue-specific fixture adapters. Run identical economic inputs and common assertions for Clanker and Bankr. Include the deposit index as a separate control.

Record actual wallet spending and refunds, basket custody, outstanding shares, reserve inventory, creator and buyer balances, pool allocations, native purchase spending and protocol fees. Calculate ownership using outstanding shares and attributable backing using recorded collateral and exact token units. Exclude creator fee credit and unsolicited donations from shareholder backing.

| Scenario | Shared economic assertions |
| --- | --- |
| E1 — Create an 850-USDC portfolio | Enforce the total spend cap and assert that the creator holds 100% of the initial redeemable backing. Reconcile backing and every additional debit. Reject an over-budget quote before approval and verify contract rollback on a failed cap. |
| E2 — Quick Buy a 100-USDC stake | From the existing vault's row, quote the shares supported by a 100-USDC maximum, show and enforce minimum shares received, and refund unused USDC. Verify increased vault backing and outstanding supply, delivery of proportional shares to the buyer, and preservation of the creator's pre-buy entitlement within documented rounding. Exercise first and repeated buys. |
| E3 — Redeem the acquired stake | Reconcile returned assets, fees and rounding. Preserve remaining holders' backing, prevent double redemption and verify rollback on failed minimums. Measure round-trip loss under controlled prices. |

Run these against small and larger budgets, mixed constituents, unequal weights, different decimals, nonzero fees and repeated deposits. Include the exact one-billion-supply, 850-outstanding, three-creator-share regression.

If E1 exceeds the cap, preserve the failed economic result and verify no registration or partial custody. Run E2 and E3 on a separately identified viable fixture so the purchase and redemption results remain interpretable.

Mocks must declare their price assumptions. A configured mock share output cannot prove affordability. Known failing economic requirements must remain explicit failing acceptance results until corrected. Accounting success alone does not satisfy a cost target.

### Economic comparison and release criteria

Benchmark buying and redeeming against directly trading the same underlying assets. Aim for parity or a saving. The [Ralph Wiggum loop plan](BANKR_RALPH_LOOP_PLAN.md#gas-and-cost-benchmark) defines the proposed 15% execution-gas tolerance for recurring multi-asset trades and the paired fork measurements. Report creation's one-time premium, net round-trip loss and user-paid fees separately. The USDC cap and initial ownership requirements apply independently.

### Implement Quick Buy through the vault

Replace the registered vault row's share-pool purchase with a quote and submission through the owning vault's issuance path. Resolve the vault by chain, factory and share address. Requote against current backing and issuance capacity before signing. Show an actionable unavailable state when the cap cannot fund a valid deposit. Test the normal row-to-wallet flow on both venues, including stale quotes, failed minimums, correct refunds and updated holdings after confirmation.

## Task 4 — Real-pool economics and bundling comparison

- Repeat E1–E3 on both native systems at a common pinned snapshot, using wallets funded only for bounded test budgets.
- Compare equivalent backing acquired through the vault and direct constituent purchases. Restore the snapshot between paths and match basket quantities and market conditions.
- Include approvals, gas, native fees, swap fees, price impact and refunds. Report first-use and existing-allowance results separately.
- Report gas units independently. Any conversion to USDC needs a stated gas price and valuation assumption.
- Also compare identical budgets where paths deliver different backing quantities. Measure ownership received in every path.
- Claim a saving only when the measured all-in cost is lower. Bundling alone does not establish a saving.
- Reproduce the reported small-portfolio configuration before economic changes, then replay it afterward.

## Implementation order and completion

1. Capture the image, GMONKEY and economic reproductions.
2. Implement metadata propagation and verify H0 images.
3. Implement snapshot-aware asset feedback and verify GMONKEY's diagnosis.
4. Add E1–E3 for both native systems and the comparison control.
5. Review and implement the contract or launch changes needed to meet the hard cap and initial ownership rule. Wire vault issuance into Quick Buy and verify it from the existing market row.
6. Run real-pool comparisons and replay the existing 56 native and ten mixed cases on the resulting candidate.
7. Run contract suites, type checks and production build, then verify the original user flows in the browser.

Save raw balances, receipts, block hashes, runtime and test revisions, source hashes, image screenshots and economic comparisons under a run-specific test-results directory. Record failed economic gates alongside passing functional results.

Completion requires working H0 images, snapshot-aware GMONKEY feedback, and a successful capped deposit-index creation, first Quick Buy and redemption using supported Clanker and Bankr basket constituents. Existing native operations require separately accounted regression coverage. Verify the creator's full initial ownership and the buyer's proportional backing on-chain. Apply the recurring gas comparison and disclose the measured one-time and round-trip costs.

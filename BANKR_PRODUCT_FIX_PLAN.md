# Portfolio images, Bankr asset availability and tokenomics

## Goal

Restore portfolio images on H0, explain and resolve unavailable Bankr constituents, and establish comparable economic tests for Clanker and Bankr. An ordinary portfolio budget must produce understandable spending and ownership.

This deliverable is a plan. Implementation should preserve user-created local portfolios and record economic failures explicitly.

## Findings from inspection

### H0 images

The H0 table and ticker in frontend/src/fusion/FusionView.tsx call h0Rows with an empty catalog array. In frontend/src/fusion/live/h0.ts, logoURI comes exclusively from that array's enrichment. This leaves no image source through the current path. The metadata publication endpoint accepts an image URI, but the confirmed portfolio metadata needs a complete path to H0 rendering.

Catalog enrichment also checks chain identity. Catalog assets use Base chain ID 8453 while development forks use 31337. Any origin mapping needs to be explicit and bound to the verified fork.

### GMONKEY

The Bankr picker reads the current public catalog. The constituent assessor reads bytecode at the selected snapshot and raises “Constituent token has no code” when it receives an empty result. The current fork starts at Base block 68,001,374. A catalog token deployed later would be unavailable there.

That is a plausible explanation for GMONKEY, pending verification of its exact address and deployment. Incorrect identity, network mismatch and RPC failure also need checking. A symbol alone is insufficient to identify the token.

### Tokenomics

Existing native tests verify collateral, inventory, refunds, fees and accounting using configurable mock native purchase outputs. They cannot establish actual price impact or affordability.

The reported Clanker draft has one billion total shares, 850 outstanding shares and three creator shares. Its reserve purchase requests almost the entire supply, producing the approximately 4.83-billion-USDC quote. Three of 850 outstanding shares represent approximately 0.353% of the initial basket, or about 3 USDC of its 850-USDC backing before subsequent changes.

The deposit-index tests already include an 850-USDC creation that gives all initial proportional shares to the depositor. Use that model as an additional comparison control.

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
| E1 — Create an 850-USDC portfolio | Enforce the total spend cap. Reconcile backing and every additional debit. Measure creator ownership and attributable backing. Detect reserve funding and allocation to other holders. A failed cap leaves no registration or partial custody. |
| E2 — Buy a 100-USDC stake | Reconcile spending, fees, received shares and attributable backing. Check existing holders for dilution. Exercise vault issuance and secondary-pool purchase as distinct operations with explicit expectations. |
| E3 — Redeem the acquired stake | Reconcile returned assets, fees and rounding. Preserve remaining holders' backing, prevent double redemption and verify rollback on failed minimums. Measure round-trip loss under controlled prices. |

Run these against small and larger budgets, mixed constituents, unequal weights, different decimals, nonzero fees and repeated deposits. Include the exact one-billion-supply, 850-outstanding, three-creator-share regression.

Mocks must declare their price assumptions. A configured mock share output cannot prove affordability. Known failing economic requirements must remain explicit failing acceptance results until corrected. Accounting success alone does not satisfy a cost target.

### Decisions required for economic release gates

- Whether 850 USDC is the total spend ceiling or target backing plus separately approved costs.
- The minimum ownership the funding creator should receive.
- Maximum creation, purchase and round-trip overhead, including whether gas counts toward each ceiling.
- Which acquisition paths Quick Buy supports and whether an automatic native trading pool is mandatory.

Propose total-budget funding and proportional ownership as defaults based on the stated product goal. Report measured results while thresholds remain undecided. Economic implementation changes follow a separately reviewed decision.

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
5. Resolve cost and ownership thresholds, then implement any required economic changes as a separate task.
6. Run real-pool comparisons and replay the existing 56 native and ten mixed cases on the resulting candidate.
7. Run contract suites, type checks and production build, then verify the original user flows in the browser.

Save raw balances, receipts, block hashes, runtime and test revisions, source hashes, image screenshots and economic comparisons under a run-specific test-results directory. Record failed economic gates alongside passing functional results.

Completion requires working H0 images, a verified GMONKEY diagnosis with useful selection feedback, and comparable tokenomics results for both systems. Economic readiness additionally requires passing the agreed cost and ownership limits.

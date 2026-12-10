> Archived historical record; commands and local evidence paths describe that
> session, not current entrypoints. See [documentation](../../README.md) and
> [open work](../../OPEN-WORK.md). Raw test-results links may be unavailable.

# Deposit-driven index refactor

## Accepted model

Portfolio shares represent proportional basket ownership. Initial USDC funding buys the basket and mints all initial shares to the funding wallet. Subsequent deposits acquire proportional basket amounts before minting shares; redemptions burn shares and return proportional backing. No fixed billion-token supply, reserve purchase, native launch purchase or pre-funded future issuance inventory.

The initial accounting denomination is one share per USDC actually spent on basket acquisition (18 share decimals). This is a denomination, not a guaranteed market price or an oracle claim about immediate basket NAV. Later share issuance follows the existing collateral proportions with conservative rounding. USDC execution uses existing typed V3/V4 routes. Maximum spend, minimum received and deadlines are enforced atomically.

## Implementation loop

1. New isolated IndexFactory and IndexVault contracts, retaining legacy deployments. Vault is its own ERC-20 share token. Explicit initialization, exact transfers, tracked collateral, scoped refunds, cleared approvals, immutable routes, ceil-rounded deposits and floor-rounded redemptions. Full redemption permanently closes a portfolio. No owner withdrawal of backing.
2. Strict deposit-model manifest and TypeScript client. Validate deployment, wallet, chain and fork context. Bind quoted actions to their inputs; revalidate after approvals. Load markets through factory events and verify receipts and share balances.
3. Integrate the deposit model into the existing Fusion interface, selected by the deployment manifest. Preserve the original navigation, market list, identity/asset picker and four-stage launch wizard. Use USDC initial funding and slippage, display calculated shares, ownership, cost and backing, and remove reserve, initial supply, creator purchase and native tax/reward controls from this model. Provide subsequent USDC deposits and redemption in the original detail layout.
4. Dedicated pinned Base fork deployment and actual mixed V3/V4 lifecycle acceptance. Verify 850-USDC-scale creation, creator ownership, a second depositor, mint/burn, cap/minimum rollback, donations, closure and wallet-context rejection. Save evidence and a running funded demo.

## Deliberate integration boundaries

This refactor replaces the native Clanker share issuance mechanism. It does not automatically create a DEX pool or inherit native Clanker trading taxes, holder rewards or creator fee income. Existing native portfolios remain on their original deployment and UI. Automated accumulation/retirement and secondary-market liquidity require separate integrations; controls must not imply they are configured in this version. This is an immutable new deployment, not an upgrade or migration of existing balances.

## Validation

Contract regression and focused tests, deployment size checks, strict TypeScript, client tests, production build and canonical fork lifecycle/browser evidence must pass before completion.

## Completed verification

The temporary standalone “FUSION INDEX” screen was rejected and removed. Both deployment models now use `StandaloneApp` and `FusionView`; the deposit model supplies a read-only snapshot adapter and its own transaction services. The main workspace runs on port 3228. Its deposit launch keeps the original Identity → Vault → Size & fees → Review & launch stages; deposit-only settings are shown inside that wizard. `OriginalIndexDetail` occupies the existing detail slot. Earlier screenshots in `test-results/deposit-index/` record the superseded standalone validation screen; current interface evidence belongs in `test-results/original-index-ui/`.

Restored-interface validation passed strict TypeScript, 96 frontend tests (one optional skip), and production build. Browser proof exercised the original wizard with actual local-fork transactions: a 5-USDC cap spent 4.950479 USDC and minted 4.950479 shares, all to the creator. The integrated detail produced a further deposit quote; a wallet change during approval stopped a second creation. No browser page errors occurred, and the test snapshot was restored. Screenshots and `browser.json` are in the current interface evidence directory.

Implemented `IndexFactory`, `IndexVault`, the typed index client and a deposit-model interface integrated into the main application's `/` route and selected by the manifest. Legacy contracts and their interface remain available for legacy manifests. The workspace selects the confirmed local index deployment; the previous configuration is backed up under `/tmp/fusion-deposit.aFGiDV/`. The temporary validation app on port 3277 was shut down after verification at the user's request. Run the workspace app with `npm run dev`; its configured local RPC remains on port 21886.

Contracts: 80 passing tests, one existing optional fork skip. Runtime sizes: IndexVault 13,293 bytes and IndexFactory 3,458 bytes, both below the 24,576-byte limit. Frontend: 93 passing tests, one optional skip; strict TypeScript and production build pass. The config dispatcher rejects native launch calls for the deposit model. Deployment import preserves the explicit model and refuses accidental overwrites.

Canonical Base-fork acceptance used a mixed NOICE V3/WETH and TEST V4 basket. An 850-USDC maximum spent 837.950568 USDC and minted 837.950568 shares, all to the creator. Unspent USDC returned to the creator; no reserve or native launch purchase occurred. A second wallet's 100-USDC maximum spent 98.997854 USDC and minted 92.803918701378394690 shares against proportional backing. Its reverse-route redemption returned 96.984535 USDC after execution costs. Shares are proportional claims, not a promise of one-USDC redemption value.

Failed creation/deposit caps and redemption minimums rolled back without partial backing or supply changes. Donated tokens did not change issuance accounting. Full redemption burned all shares and permanently closed the vault. Wrong wallet/network and mutated quotes were rejected. Browser proof confirmed the flat launch form, absence of reserve/supply controls, and cancellation before portfolio submission when the wallet changed during approval. A persistent mixed portfolio remains in the new demo. Evidence and reproduction commands are saved in `test-results/deposit-index/`.

Uploaded identity metadata on the development fork is now persisted outside the contract when its inline URI exceeds 2 KB. The wizard automatically writes the complete JSON (including uploaded image and links) to `frontend/.fusion-metadata/` and commits a content-addressed `/api/identity/<sha256>` URL. Keep that directory and the app origin available to resolve existing portfolios; this is local demo storage, not IPFS publication. POST is restricted to chain 31337, same-origin browser requests and 5 MB payloads, with a 256-file cap. Public deployments still require published HTTPS/IPFS metadata. The contract URI limit is unchanged.

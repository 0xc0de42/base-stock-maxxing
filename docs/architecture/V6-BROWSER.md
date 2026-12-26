# Fusion V6 browser demo

This is a disposable local deployment of the strategy factory. The populated preset on port 3000 deploys its own V6 factory for 96 portfolios. The two presets have separate chains, metadata and browser storage. The [original USDC-only runner](VAULT-STRATEGIES-DEMO.md) remains independent.

## Local commands
The browser and backend share the indexed demo RPC queue. Fresh acceptance runs keep block timestamps fixed so time-based pool prices stay constant across approval and execution. Interactive starts and replays leave the clock alone.

The disposable backend verifies approved launch receipts and checks their registered routes for the basket picker. Historical scanning starts at the fork pin. The earlier AX1 launch is on the approved list and its route is registered during fixture deployment.


Use the installed project dependencies, Docker Compose and Linux amd64 Base Anvil. Run from the repository root. The first startup checks or downloads the pinned Base Anvil binary. It needs historical state from the public Base endpoint at block 68,001,374. Keep the ports in the table free for a new run.

| Fixture | Browser | RPC |
| --- | --- | --- |
| Populated indexed preset | 127.0.0.1 port 3000 | 8545 |
| Original V6 runner | None | 18545 |
| V6 browser | [127.0.0.1 port 3100](http://127.0.0.1:3100) | 18546 |

```sh
npm run demo:v6
npm run demo:v6 -- check
npm run demo:v6 -- accept
```

The first command prepares and serves the demo. The check reads the selected instance and validates the deployed contracts against the website configuration. The acceptance command can also start from scratch. It uses Playwright Chromium and sends real transactions on the disposable fork. Run it before using the new environment for other launches. Use an isolated browser profile and a local test wallet. Both presets have chain ID 31337. Check the RPC port, deployment and block hash before signing. The command rejects conflicting environment overrides. No production keys are needed.

The [Compose project](../../docker/v6-browser.compose.yaml) binds the wallet RPC and app only on loopback. The backend and frontend share the fork's network namespace. The artifact directory is `test-results/v6-browser/`. The deployment manifest and local fixture describe the verified contracts and selected assets. The funding record pins the Anvil instance. The command does not refill spent balances or replace an existing factory on re-entry.

To stop the web services without losing the in-memory chain, run `docker compose -f docker/v6-browser.compose.yaml stop frontend backend`. Starting the app again with the first command retains that chain. Stopping the Anvil container ends the disposable fork. For a fresh run, preserve the evidence directory under a new name before starting a different instance. Never resume journals from another chain.

## Settlement and evidence

The V6 factory creates a portfolio-specific allocator at launch. The creation tuple always uses basket, creator and Avantis order, followed by two reserved slots that must be zero. The allocator rejects a nonzero reserved weight, and its `FeeAllocated` and `Configured` events keep matching zero fields. Avantis is the only strategy route. Rates are inclusive. The protocol share comes out first. The last active non-basket destination gets any rounding remainder. The first purchase has a 5 USDC gross ceiling and 1% protection. Approval can move the head. Replay the exact reviewed call before submission and require a new review if the cost changes.

A second holder buys and sells during local simulation. That discarded call is separate from the signed launch, whose receipt identifies the actual creator and parent. A parent purchase can emit fees at multiple contracts. Verify parent and child emissions separately and reconcile the amounts at the receipt block. Each fee credit is local. Ordinary trades do not contact remote venues.

The operator uses the verified browser launch records. The treasury owns its avUSDC, and realized proceeds return to the treasury. There is no public deployment or shareholder entitlement in this version.

## Rehearsal and inspection

1. Open Markets on port 3100. The initial leaf holds NVDAc. The browser creates a parent containing AAPLc, AX1 and shares of the leaf, followed by an independent control. Signer 0 creates both portfolios. Compare the images on Markets with their detail pages.
2. Check the parent review against its receipt. Its weights are 40% basket, 10% creator and 50% Avantis. The control uses 40% basket and 60% creator. Signer 1 then purchases parent shares and sells half.
3. Open the operator report. Additional buys and sales accrue the configured 1 USDC Avantis minimum. The operator invests and unwinds Avantis. The guardian then pauses the route, a new investment is rejected, trading continues while paused, and the route resumes. The route is active in the funded demo.
4. Inspect the closeout report. The runner snapshots this dedicated chain, tests a final exit and post-close unwind, then restores the funded state and verifies the head and balances. Keep other wallets idle during this step. Closeout receipts describe the discarded branch.

The per-instance directory under `test-results/v6-browser/` contains the following evidence.

| Path | Evidence |
| --- | --- |
| `deployment.json` | Contract, route registration, approval and leaf receipts |
| `browser/demo.md`, `browser/environment.json` | Walkthrough, wallet roles, fork and source hashes |
| `browser/*-review.json`, `browser/*-settlement.json`, `browser/*.png` | Reviewed quantities, receipt-block balances and desktop and mobile captures |
| `operator/journal.json`, `operator/report.json` | Signed intents, confirmed operations, recovery checks, Avantis proceeds and pause evidence |
| `operator/funded.json`, `operator/closeout.json` | Funded state, final fees, residual cash and restoration proof |

After a completed run, repeating `npm run demo:v6 -- accept` verifies the existing browser transactions, operator receipts and restoration block without submitting new transactions. A partial browser journal requires inspection. Keep its original transaction claims intact. For a read-only browser rehearsal, run the first command above, then run the following from the repository root.

```sh
export DISPOSABLE_VAULT_FORK=1 RPC_URL=http://127.0.0.1:18546
export FUSION_BASE_FORK_FILE="$PWD/test-results/v6-browser/base-pin.json"
export FRONTEND_URL=http://127.0.0.1:3100
node --import ./scripts/register.mjs tests/browser/v6-browser.mts --review-only
```

The [treasury settlement policy](V6-TREASURY-SETTLEMENT.md) describes the proposed fixed beneficiary for a future version. The deployed demo cannot pay out residual cash.

## Local approval recovery

The browser serializes V6 submissions for the same wallet and deployment and checks unresolved steps again when saving the intent. After an ambiguous response, inspect the original transaction before retrying. The browser records the nonce from a verified transaction even when the receipt arrives immediately. An approval nonce hint alone cannot establish which transaction mined.

The [queued approval repair procedure](TRANSACTION-RECOVERY.md) has a dedicated V6 mode. Use it only after confirming the exact queued approval and pausing submissions. Run it on the host from the repository root with the hash, sender and nonce from the affected transaction.

```sh
DISPOSABLE_VAULT_FORK=1 node --import ./scripts/register.mjs scripts/demo/approval-repair.cts \
  --v6 --drop "$HASH" "$SENDER" "$NONCE"
```

This mode checks the V6 manifest and pin in `test-results/v6-browser/` and targets only port 18546. It records proof for the browser to verify through its read-only fixture mount. Never use the command to resolve a mined transaction.

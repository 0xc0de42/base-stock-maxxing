# Browser transaction recovery

Wallet writes use a browser IndexedDB journal shared by portfolio
operations and Quick Buy. Each reviewed step records its account, deployment
scope, canonical review block, deadline, call destination/value/calldata hash and
expected launch or swap identity before requesting a signature. The scope includes
the canonical deployment-block hash, so a fork reset cannot reuse another execution
instance's history. An IndexedDB unique key excludes unresolved duplicate steps
across tabs. Approval resets and approvals share the same exclusion key.

New live drafts carry a random local identifier across navigation and reload.
The index client binds the factory salt to the draft, account, deployment,
identity, basket, fee terms and purchase limits. A refreshed review of that
draft can recover the same predicted vault. Start Over generates a new draft.
The creation lock covers reconciliation, approval and simulation. Recovery
checks for a verified creation before asking for another approval, even when
the old review expired or the first purchase consumed the allowance. A draft
saved before this change can only recover by matching its original review
or the recorded transaction.

The adapter requests a signature once. It records the returned transaction hash
before receipt polling. Explicit rejection releases the reservation; transport loss
after a wallet prompt remains ambiguous and reserved. Recovery reads transactions,
receipts and canonical blocks without requesting signatures. A known submitted nonce
allows identifying a different replacement or cancellation; an estimated nonce alone
only permits recovery of an identical call. Identical fee replacements retain both
hashes. Reverts, replacements and cancellations never count as successful delivery.

A confirmed status requires matching chain, account, destination, value, calldata,
nonce when known, receipt identity and canonical block. Operation-specific events
verify approvals, bounded spending, recipient and minimum delivery. Portfolio
creation additionally verifies registration and immutable vault configuration at the
receipt block. A reorg invalidates the journal outcome and publishes invalidation to
shell/detail readers. The shell discards its previous verified snapshot immediately;
reads behind a verified launch receipt cannot supersede that receipt's required view.

A transaction on the active indexed deployment also records its reviewed terms: the
limit, gross amount, shares, basket, fees, child settlements and quote block. After
mining, the app verifies the deployment again and compares these terms with the
receipt and the balances at its block. That covers the fee event of the basket and
of each child, the fee escrow, the basket's cash and the holder's payment. The price
may move only inside the signed limit; the basket and the fee rates may not. A wallet
has at most one open submission per deployment, and the journal checks this again
when it saves the intent. Without browser storage it refuses to sign. Vaults of an
earlier factory, and records saved before the plain vault had reviewed terms, keep
the event checks above. An open record blocks the next step until its receipt is
found.

For an older vault, storage failure keeps known hashes in memory and reports a warning before signing
and a manual-tracking hash after submission. This fallback cannot provide durable
reload recovery or cross-tab exclusion. Unresolved entries are retained without an
age limit. Confirmed draft identifiers remain available for reconciliation.
Other settled history retains fifty entries per scope. A connected wallet on
the correct network resumes read-only recovery every fifteen seconds while
visible and online. It also resumes on focus, reconnect and visibility changes.
This does not depend on any pending shell read. No recovery path retries a wallet submission automatically.

Activity summaries and pending Quick Buy checks use the journal scope, including
the deployment-block hash. A previous fork's pending summary cannot lock a buy
on a different execution. Legacy unscoped summaries require a matching canonical
receipt on the current network before import. Unverified history can remain
absent after migration. An unavailable historical block can suppress that scope's
activity without obscuring other balances.

## Local queued launch approval

Only the operator of the indexed demo can remove one verified queued launch
approval. Confirm the Compose project, ports, wallet address, transaction hash
and actual submitted nonce first. Pause wallet submissions during the check.
From the repository root, with the same Compose environment and image as the
running preset, set `HASH`, `SENDER` and `NONCE` to the exact values. This command
changes the local pool and writes evidence to the selected demo volume.

```sh
docker compose -p "${FUSION_PRESET_PROJECT:-fusion-demo-indexed}" \
  -f compose.yaml -f docker/demo-vault.compose.yaml -f docker/demo-base.compose.yaml \
  -f docker/demo-indexed.compose.yaml -f docker/demo-preset.compose.yaml \
  run --rm --no-deps -T populate node /app/scripts/demo/approval-repair.cts \
  --drop "$HASH" "$SENDER" "$NONCE"
```

The CLI uses the preset's direct loopback RPC and `/demo/indexed.json`. It checks
Anvil chain 31337, the saved Base pin in `/demo/fork.json` and its hash, the deployment
anchor, factory code, the factory's version, implementation, executor and
settlement token, the receipt and transaction lookups, both pool sections and
their combined count. It requires a nonce above the next pending nonce,
zero ETH and exactly 5 USDC approved to the active factory. The `--drop` mode
requires the exact hash back from `anvil_dropTransaction` and successful
absence checks. On Base Anvil v1.5.1 this call can return null and leave a
nonce-gap approval in the pool. The command stops without trying another method.

**Pause every wallet, relayer and script submitting for this sender before
using `--drop-sole-queued`. Keep submissions paused until the command finishes.**
The operator may explicitly replace the last line of the command above with
`--drop-sole-queued "$HASH" "$SENDER" "$NONCE"` only if the approval is still
queued. This invokes `anvil_removePoolTransactions` for the sender. Anvil can
remove every transaction for that sender, including one submitted between the
final check and removal. The checks and removal are separate RPC calls.

This mode verifies the entire pool twice, including immediately before removal.
The exact approval must be the only transaction across all senders. The latest,
pending and block-pinned sender counts must agree below the submitted nonce.
The deployment, canonical head and next nonce must remain unchanged through
the post-check. A successful JSON-RPC null result also requires an empty pool
with zero reported counts and null transaction and receipt lookups. Evidence
records mode `sole-queued`, the null result and the pool change from one to
zero. Only hash mode records a returned `droppedHash`.

The CLI exclusively creates `/demo/approval-removal-<hash>.json` and removes
its own incomplete file on failure. A forced interruption can bypass cleanup.
Investigate an interrupted operation or failed post-check before proceeding.
A previously missing transaction cannot be certified retroactively from null
lookups. Never fabricate or edit evidence.

Keep the web service bound to loopback and its demo volume read-only. The trust
boundary is the local server and the operator-controlled volume. No signing key
is used. On the next normal retry from the original browser origin, a same-origin
GET to `/api/local-approval-repair?hash=<hash>` on localhost or 127.0.0.1 checks
the evidence against the current fork, pool, nonce and receipt again. The response
is uncached. The browser independently checks the journal identity and canonical
blocks before a revision-checked update retains the cancelled record and releases
only its reservation. The public RPC stays read-only. This cannot repair creations,
reset nonces, authorize an automatic resend or clear history by URL.

## Review and output guarantees

Account/network/factory binding, canonical review blocks, deadlines, exact bounded
approvals and funded simulation remain required before sending. Index and Quick
Buy flows retain their original multi-step consent, recheck the approval block and
allowance, and simulate the funded call before its separate wallet confirmation.
Quick Buy also rejects route changes and loss of its original slippage floor.

Index `redeemInKind(shares, deadline)` has no per-asset minimum arguments. The client
checks the reviewed basket against a fresh `previewRedeem` before sending, and the
receipt verifies the holder, exact burned shares and emitted basket. The contract
transfers its current proportional accounted backing. Neither the client-side check
nor the receipt adds an onchain minimum-output guarantee to this ABI.

## Navigation boundary

After receipt, transaction, registration and launch checks succeed, the same
verified evidence goes to the initiating wizard and to `subscribeLaunchEvidence`.
The current wizard opens the share immediately if the account, issuance model,
chain and factory still match. It refreshes the shell in the background.
A pending launch can be checked again without requesting a signature.
Background recovery updates activity and invalidates matching data. It never
redirects a user who has left the wizard. The wallet's Activity list offers
an explicit link for tracked, confirmed launches with a known share and mined
block. Selecting that link invokes the same configured market reader.

Discover, the wizard and detail use `/`, `/launch` and `/portfolio/<share>`.
Opening a bare portfolio address resolves ownership against configured hosts.
A verified owner adds `chainId` and `factory` to the current history entry.
The URL can restrict a market to a configured deployment. It cannot add one.
Wrong scopes and malformed addresses leave the market closed. Reload and
Back/Forward restore the route. Drafts and account-specific values remain
isolated from other wallets. Index detail renders the verified detail snapshot,
so a subsequent poll can replace totals without remounting the user’s form.

## Verification

Run the isolated operator and browser fixtures from the repository root.

```sh
node --import ./scripts/register.mjs --test tests/unit/frontend/local-approval-repair.test.mts
node --import ./scripts/register.mjs tests/browser/local-approval-recovery.browser.mts
```

- `npm run test:recovery`: real Chromium IndexedDB persistence, cross-tab exclusion,
  reload recovery, reorg invalidation and visible storage-failure fallback with
  simulated RPC responses.
- `npm run test:shell`: hook ownership, stale responses, launch receipt readiness,
  lagging RPC and immediate reorg invalidation.
- `npm run test:index-chain`: isolated funded index approval, creation, deposit,
  quote/in-kind redemption, read-only recovery and local chain reorg invalidation.
  Its settlement-only basket uses local fixture infrastructure and no upstream RPC.
  This command is also included in `npm test` and `npm run validate`.

These local and simulated tests do not replace funded running-application browser
checks for wallet prompts, activity presentation and component navigation.

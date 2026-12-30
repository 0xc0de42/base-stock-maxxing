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

The Compose demo and split development stacks with `APP_ENV=dev` keep the
frontend separate from the chain volume and decline approval-removal
requests with 404. A missing receipt leaves the journal reservation in
place. Keep the wallet, submitted hash, original origin and matching
deployment evidence for reconciliation. Do not clear the journal or
resubmit an unresolved approval.

Only the staging fork exposes operator evidence through the restricted
launcher operation. Follow the [staging recovery checks](SPLIT-RUNTIME.md).
The local approval-repair tests below exercise the separate file-based
frontend fixture. They do not enable approval removal in the Compose demo.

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

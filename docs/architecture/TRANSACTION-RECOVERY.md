# Browser transaction recovery

Wallet writes use a browser IndexedDB journal shared by native portfolio operations,
index operations and Quick Buy. Each reviewed step records its account, deployment
scope, canonical review block, deadline, call destination/value/calldata hash and
expected launch or swap identity before requesting a signature. The scope includes
the canonical deployment-block hash, so a fork reset cannot reuse another execution
instance's history. An IndexedDB unique key excludes unresolved duplicate steps
across tabs. Approval resets and approvals share the same exclusion key.

The adapter requests a signature once. It records the returned transaction hash
before receipt polling. Explicit rejection releases the reservation; transport loss
after a wallet prompt remains ambiguous and reserved. Recovery reads transactions,
receipts and canonical blocks without requesting signatures. A known submitted nonce
allows identifying a different replacement or cancellation; an estimated nonce alone
only permits recovery of an identical call. Identical fee replacements retain both
hashes. Reverts, replacements and cancellations never count as successful delivery.

A confirmed status requires matching chain, account, destination, value, calldata,
nonce when known, receipt identity and canonical block. Operation-specific events
verify approvals, bounded spending, recipient and minimum delivery. Native and index
creation additionally verify registration and immutable vault configuration at the
receipt block. A reorg invalidates the journal outcome and publishes invalidation to
shell/detail readers. The shell discards its previous verified snapshot immediately;
reads behind a verified launch receipt cannot supersede that receipt's required view.

Storage failure keeps known hashes in memory and reports a warning before signing
and a manual-tracking hash after submission. This fallback cannot provide durable
reload recovery or cross-tab exclusion. Unresolved entries are retained without an
age limit; settled history retains fifty entries per scope. Visible, online shell
polling resumes all owning backends' transaction recovery. No recovery path retries
a wallet submission automatically.

## Review and output guarantees

Account/network/factory binding, canonical review blocks, deadlines, exact bounded
approvals and funded simulation remain required before sending. Native approvals
invalidate the prepared action so execution requires a fresh review. Index and Quick
Buy flows retain their original multi-step consent, recheck the approval block and
allowance, and simulate the funded call before its separate wallet confirmation.
Quick Buy also rejects route changes and loss of its original slippage floor.

Native in-kind redemption signs per-constituent minima and a settlement-token minimum.
That settlement minimum includes both strategy cash and any settlement-token basket
constituent; its receipt check verifies the actual settlement-token transfers.

Index `redeemInKind(shares, deadline)` has no per-asset minimum arguments. The client
checks the reviewed basket against a fresh `previewRedeem` before sending, and the
receipt verifies the holder, exact burned shares and emitted basket. The contract
transfers its current proportional accounted backing. Neither the client-side check
nor the receipt adds an onchain minimum-output guarantee to this ABI.

## Navigation boundary

Verified launch evidence is exposed through `subscribeLaunchEvidence`. Shell and
detail hooks refresh matching account/deployment/identity reads and request catalog
revision checks. Recovery does not automatically navigate after reopening the app.
Existing user-initiated confirmation navigation remains component-owned. A future
recovered-launch navigation action must bind the current account, deployment,
execution instance and verified identity and must not interrupt an unrelated view.

## Verification

- `npm run test:recovery`: real Chromium IndexedDB persistence, cross-tab exclusion,
  reload recovery, reorg invalidation and visible storage-failure fallback with
  simulated RPC responses.
- `npm run test:shell`: hook ownership, stale responses, launch receipt readiness,
  lagging RPC and immediate reorg invalidation.
- `npm --prefix frontend run test:chain`: funded isolated Clanker and legacy Bankr
  lifecycles, including native bounded approvals, creation, basket/pool operations
  and Quick Buy issuance. Native launch pricing is explicitly mocked.
- `npm --prefix frontend run test:native-chain`: isolated native Clanker integration
  using production calldata and real PoolManager custody; native pricing is mocked.
- `npm run test:index-chain`: isolated funded index approval, creation, deposit,
  quote/in-kind redemption, read-only recovery and local chain reorg invalidation.
  Its settlement-only basket uses local fixture infrastructure and no upstream RPC.
  This command is also included in `npm test` and `npm run validate`.

These local and simulated tests do not replace funded running-application browser
checks for wallet prompts, activity presentation and component navigation.

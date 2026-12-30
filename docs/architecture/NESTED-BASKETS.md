# Nested basket reads

Both endpoints serve the active vault deployment under the indexed route
policy. The private chain reader verifies the Base fork pin and factory
wiring. The Fusion API uses PostgreSQL for the indexed deployment.

The populated preset uses the [vault wallet and fork checks](PRESET-BROWSER.md).
The Next.js bridge accepts JSON POST requests on two fixed paths. It checks
the shared schemas on both sides, rejects cross-site requests and sends
no browser credentials to the catalog backend. Both routes disable caching.
The client must discard a response if the active account, deployment, draft
or referenced block changes.

| Path | Request | Successful response |
|---|---|---|
| `/api/v1/nested/catalog` | [Catalog request](../../packages/catalog-contracts/src/nestedCatalog.ts) with factory, query, draft and pagination | Snapshot, coverage, filtered rows and selected-item status |
| `/api/v1/nested/simulate` | [Vault action](../../packages/catalog-contracts/src/nestedSimulation.ts) with sender, canonical block hash, deadline, limit and operation-specific terms | Result with ordered vault evidence or a typed simulation error |

The body limit is 16 KiB. Invalid queries return HTTP 400. A missing backend,
an invalid response or an unsupported configuration must leave the action
unavailable. A simulation can fail on a valid request. Check the Result
discriminant before using any amounts. Numeric token quantities travel as
decimal strings in raw units. The catalog returns a coverage indicator so
a partial total can be distinguished from a complete zero.

## Indexed review handoff

Fusion validates the draft or action and reads the current execution
checkpoint. A review requires matching hashes from the verified head, local
stream and completed Fusion cursor. The API listens for `review_result`
before inserting a short-lived `fusion_app.review_request`. The reader
listens for `review_work` and checks the pending view on startup, reconnect,
notification and timeout. Notifications contain no request data.

The [reader](../../packages/indexer/reader/review/worker.ts) processes up to
two requests concurrently. It validates the [internal schema](../../packages/catalog-contracts/src/nested-review.ts)
and action digest again. For child checks it obtains vault assets and supply
from canonical bindings, verifies the approved preview address and code hash,
and checks the preview's funding. The picker prioritizes selected children,
checks at most 128 candidates before pagination and reports unverified
admissions as unknown. A failed round trip can establish unavailability.
The draft digest, child address, selection count, route policy and block
must match for a positive admission.

Child requests expire after 30 seconds and basket requests after 35 seconds.
Fusion deletes a request on completion or cancellation. The reader checks the
latest fork identity and hash before and after the reads. It can publish
`chain_ops.review_result` only against a still-active request. The API
checks the request ID, deployment, sender, digest, block and expiry again
before serving a result. Results expire within ten seconds, and both owners
purge expired rows. A picker continuation requires the original ranking and
unexpired evidence. A funded simulation always requires a new request.

## Execution boundary

The reader selects the configured factory, implementation and local RPC
from the indexed deployment, and refuses a factory of another execution
version. The vault emits `FeeCharged` for every trade. Its protocol, creator
and accumulation amounts must add up to the total fee. The browser cannot choose an RPC method, target
RPC server, raw transaction, trace options or state overrides. Simulation
never broadcasts a transaction. A simulated allowance is useful only for
review. The wallet must still authorize the cap and reproduce the reviewed
economics against actual funded state before submitting.

The launch helper exercises a separate buyer and seller within a discarded
call. Its predicted address belongs to the helper. The creator's own
factory prediction and actual transaction require separate validation.
For an existing redemption, skip floor-rounded zero quantities just as the
vault does. The launch helper has a stricter nonzero round-trip requirement.

The app applies the same review to both execution versions. It verifies the
deployment, its preview and the preview's funding at the quote's block. When
two legs of a basket or of its children share a pool, it needs this
simulation, or it refuses the quote. The quote is bound to the deployment and
the block. The fee that the vault previews must follow from its own fee
settings, and the fees of a launch must match the rates and the split that the
creator chose. Before the wallet opens, the app quotes the same quantities again
and refuses any change of amounts, fees, child records or predicted address.
Vaults of an earlier factory are outside this review: their preview may be
out of date and the simulation doesn't serve them. The app checks their
factory, executor and call limits.

Child fees are already included in the parent's purchase cost or deducted
from the child's sale proceeds. Sum each vault's fee once for reporting.
Compare ordered child records individually before signing. Where execution
cannot be reproduced reliably, keep the affected action unavailable.
Reconcile any broadcast operation against the canonical receipt before
requesting another signature. See [transaction recovery](TRANSACTION-RECOVERY.md).

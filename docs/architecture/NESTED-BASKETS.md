# Nested basket reads

Both endpoints serve the active vault deployment when it uses the indexed
route policy, execution version 5 or 6. Version 5 may use any local RPC.
Version 6 needs its own port or the preset.

The populated preset uses the [V6 wallet and fork checks](PRESET-BROWSER.md).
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

## Execution boundary

The server selects the configured factory, implementation and local RPC
from the indexed deployment, and refuses a factory of another execution
version. The fee parts come from the vault's own fee event: `FeeCharged` for
version 5, `FeeAllocated` for version 6. Only version 6 launches carry
weights, and only its results have an allocator amount. For version 5 both
are absent, not zero. The browser cannot choose an RPC method, target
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

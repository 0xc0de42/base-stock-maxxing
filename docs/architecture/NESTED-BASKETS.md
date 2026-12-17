# Nested basket reads on the indexed V6 preset

The populated preset uses the [V6 wallet and fork checks](PRESET-BROWSER.md).
The Next.js bridge accepts JSON POST requests on two fixed paths. It checks
the shared schemas on both sides, rejects cross-site requests and sends
no browser credentials to the catalog backend. Both routes disable caching.
The client must discard a response if the active account, deployment, draft
or referenced block changes.

| Path | Request | Successful response |
|---|---|---|
| `/api/v1/nested/catalog` | [Catalog request](../../packages/catalog-contracts/src/nestedCatalog.ts) with factory, query, draft and pagination | Snapshot, coverage, filtered rows and selected-item status |
| `/api/v1/nested/simulate` | [V6 action](../../packages/catalog-contracts/src/nestedSimulation.ts) with sender, canonical block hash, deadline, limit and operation-specific terms | Result with ordered vault evidence or a typed simulation error |

The body limit is 16 KiB. Invalid queries return HTTP 400. A missing backend,
an invalid response or an unsupported configuration must leave the action
unavailable. A simulation can fail on a valid request. Check the Result
discriminant before using any amounts. Numeric token quantities travel as
decimal strings in raw units. The catalog returns a coverage indicator so
a partial total can be distinguished from a complete zero.

## Execution boundary

The server selects the configured V6 factory, implementation and local RPC
from the indexed deployment. The browser cannot choose an RPC method, target
RPC server, raw transaction, trace options or state overrides. Simulation
never broadcasts a transaction. A simulated allowance is useful only for
review. The wallet must still authorize the cap and reproduce the reviewed
economics against actual funded state before submitting.

The launch helper exercises a separate buyer and seller within a discarded
call. Its predicted address belongs to the helper. The creator's own
factory prediction and actual transaction require separate validation.
For an existing redemption, skip floor-rounded zero quantities just as the
vault does. The launch helper has a stricter nonzero round-trip requirement.

Child fees are already included in the parent's purchase cost or deducted
from the child's sale proceeds. Sum each vault's fee once for reporting.
Compare ordered child records individually before signing. Where execution
cannot be reproduced reliably, keep the affected action unavailable.
Reconcile any broadcast operation against the canonical receipt before
requesting another signature. See [transaction recovery](TRANSACTION-RECOVERY.md).

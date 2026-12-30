# Private Fusion indexing runtime

The candidate has isolated [consumer settings](../../backend/src/indexing/settings.ts), [reader settings](../../packages/indexer/reader/settings.ts), [Ponder settings](../../packages/indexer/settings.ts) and [fork policy](../../backend/src/indexing/fork-policy.ts). Run `npm run test:indexer` for the contract tests. The socket and network topology below describes the integration boundary. These tests create no listeners or mounts. Current launchers, ingress, operator files and product settings still follow [Fork runtime](FORK-RUNTIME.md) and [Split runtime](SPLIT-RUNTIME.md).

## Current profiles

| Profile | Current boundary | Fork-specific checks |
| --- | --- | --- |
| Local demo and preset | The local Next server and catalog use loopback RPC. The wallet sees a loopback endpoint. The launcher owns Anvil state and the demo accounts. | Verify the Base pin, indexed manifest, instance, deployment block and code. Local V5 previews require policy 1 and a funded preview contract. |
| Split dev | The frontend uses a service token at `gateway:8080` and advertises `127.0.0.1:8546` to the wallet. The backend shares Anvil networking and mounts the chain read-only. | `EXPECTED_CHAIN_ID=31337`. Signed wallet submissions pass the restricted listener. The backend can currently obtain Anvil signer 16 for local route registration. |
| Staging | Caddy shares Anvil networking. The API host targets the Preview OIDC gateway on 8080 and the wallet host targets 8546. Only staging accepts operator approval-removal evidence. | Same fork checks and funded preview as dev. Validate the Preview deployment allowlist. Preserve the manual Anvil lifecycle. |
| Live Base | Disabled. No production profile, wallet path or signer. | 8453 identifies the upstream Base pin only. Reject live execution, including a Base manifest mixed with local fork evidence. |

The existing [startup probe](../../backend/src/startup.ts), [vault wiring](../../packages/fusion-read/src/vaultWiring.ts) and [route service](../../backend/src/catalog/trading-routes/service.ts) check the deployment and verifier. A syntactically valid profile cannot establish any of those facts.

## Candidate process boundaries

Give each child its own explicit environment. Both the consumer and reader accept `CHAIN_SCOPE_ID`, `INDEX_GENERATION_ID` and `DATABASE_URL` with a dedicated password at `postgres:5432` or loopback. The only optional process metadata is `PATH`, `HOME`, `HOSTNAME`, `NODE_ENV`, `NODE_VERSION` and `YARN_VERSION`. Exclude root environment files, PG overrides, RPC aliases, signing material and legacy registration switches. Never log connection strings or SQL query parameters.

| Process | Access |
| --- | --- |
| Fusion consumer | Login `fusion` writes its application tables and reads selected views. `PONDER_SQL_URL` is `http://ponder:42069/sql` or the isolated fixture's loopback HTTP port ending in `/sql`. Allow SQL and SSE. Deny node, wallet and public RPC egress, including host routes. Give Fusion its own network namespace. |
| Ponder | Login `ponder` owns physical history. The fixture uses `PONDER_LOCAL_RPC_URL`, an independently checked 31337 factory anchor and a private SQL listener. No archive credentials in this fixture. |
| Reader | Login `chain_reader` writes designated `chain_ops` records only. Require `EXPECTED_CHAIN_ID=31337`, `CHAIN_READER_RPC_URL=http://127.0.0.1:8545` and `FUSION_VALUATION_INTERVAL_MS` from 15000 to 120000. Read-only methods, no listener, signer, operation socket or arbitrary calls. |
| Migration tool | Short-lived `migrator` login for app schemas and publication. No service inherits it. |
| Fork launcher | No database access. Keep provider secrets, verifier signer and staging evidence here. Keep the internal queue on 8545 and raw Anvil on 18567 private. Only trusted chain clients may reach the queue. |

The integrated frontend calls Fusion directly on the private network or via staging HTTPS on the API host. Fusion on 3001 authenticates the dev token or staging Preview identity. Route only the wallet host to the launcher's 8546 listener. Accept allowlisted reads and single signed 31337 submissions. Check origin, pin, instance, generation and deployment before queueing and again before sending. Keep wallet access closed on failed runtime checks while the private queue, reader and indexer start independently.

## Private Unix sockets

Use separate per-environment directories under `/run/fusion/<profile>/`. Each listener runs as a dedicated non-root owner. Use directory mode 0750, socket mode 0660 and a distinct group per caller. Reapply ownership and modes on restart. Only the listener mounts its directory writable. Client mounts are read-only. Exclude Caddy, frontend, reader and Ponder from all four mounts. Never mount the Docker socket, node files or keys with them.

| Socket | Listener | Sole client and allowed operations |
| --- | --- | --- |
| `health/api.sock` | Fusion | Container-local health probe, no shared mount. GET `/api/v1/health` only. |
| `runtime/api.sock` | Fusion | Fork launcher. GET `/api/v1/runtime` only. |
| `deployment/api.sock` | Fusion | Host deployment account. GET either status path. Run chain checks in the fork namespace. |
| `operations/fork.sock` | Launcher | Fusion only. Verifier readiness, explicit route registration and staging-only approval proof. |

Select the caller by listener. Reject all other methods, paths and queries. No public fallback or bearer credential unlocks these sockets. Missing mounts or incorrect permissions close the affected capability only.

## Restricted fork operations

The API obtains current verifier readiness on the operations socket. The launcher independently verifies 31337, the pin, instance, manifest, factory, local executor implementation, policy 1 and configured verifier signer at the current head. Fusion compares the binding against its expected deployment. The reader has no launcher access. Its contract is a narrow read-only view of Fusion's latest successful observation containing only the fork binding, verifier, observation time and expiry. The view is separate from the reader's independent `chain_ops.active_head`. It carries no credential, command or registration intent. This observation view and the operation transport are not installed by the fixture migration.

Withdraw the observation on signer or socket failure. Invalidate on expiry, a new head or a changed binding. Check freshness again when serving a previously visible choice. A matching row permits only a read-only registration simulation from the verifier address. Hide candidates needing registration on failure. Existing canonical registrations still require current route checks.

Only an authenticated explicit selection may request registration. Send a typed operation with the token and bound canonical launch, deployment, path and digest evidence. Reject arbitrary URLs, methods, accounts, destinations, calldata and caller-selected paths. Never authorize submission from a stored observation. The launcher repeats identity and current evidence checks, simulates pending state and serializes submissions per signer. Skip stocks and matching registrations. Require a verified receipt and matching digest. Reconcile uncertain submissions read-only without automatic resubmission. Approval proof accepts only a transaction hash on a matching staging fork and checks the operator record inside the launcher.

# Indexed staging cutover

Use the manual **Restart staging Anvil** workflow with reason `cutover` for
the first switch. It accepts a master dispatch only. A normal release requires
the healthy indexed topology and refuses a legacy or partially switched host.
The workflow and [ordinary releases](LIGHTSAIL-DEPLOYMENT.md) share one
concurrency group and the host lease at `/opt/base-stock/deployment.active`.

The first switch requires a maintenance window. Rehearse with an isolated copy
of a populated, pruned checkpoint first. Keep public mutations blocked outside
the stack until the authenticated Preview checks and the recovery drill pass.
The workflow starts Caddy to test HTTPS, so stopping Caddy alone cannot enforce
that window. Rehearsal evidence must include old vaults, holdings, exits,
journal reconciliation, matching PostgreSQL recovery and a failed promotion.
A passing mocked workflow test does not establish any of these.

## Native ETH route policy

An ordinary release or a node restart preserves the deployed contracts.
A policy 1 checkpoint can resume USDC and WETH trading with its original
executor and preview. Only a new policy 2 deployment enables
[ETH-paired markets](CLANKER-VAULT-EXECUTION.md#indexed-native-eth-routes).
Both policies use execution version 5. Keep the policy in the manifest
equal to the executor getter. The private operations profile omits
`policy` for existing policy 1 messages and carries `policy: 2` for the
new deployment.

1. Rehearse on an isolated, populated copy of the same pinned 31337 fork.
   Preserve the matched checkpoint described below and reconcile pending
   registrations before changing the binding. Confirm the old holdings and
   record representative USDC and WETH exit quotes.
2. For a new indexed deployment, the [local deployer](../../scripts/contracts/deploy-clanker-vault-local.cts)
   takes `--indexed-markets` and `--manifest` with an unused output path.
   On a populated copy pass the active manifest via `--previous-manifest`.
   Keep the old receipts separately. The new manifest records a new market
   executor, registry, factory and preview through its addresses and
   receipts. It retains up to six previous vault factories and the earlier
   deposit deployment. Stop if history would overflow. Earlier vaults trade
   through their original contracts. Only the active factory accepts new
   launches in the app.
3. Verify the candidate pin, receipts, code and binding for each factory.
   Check the active executor against the policy-specific creation and runtime
   hashes in the [launcher](../../scripts/demo/fork-ops-identity.cts), the
   [reader's deployment checks](../../packages/indexer/src/deployment.ts)
   and the [preview allowlist](../../packages/fusion-read/src/vaultWiring.ts).
   Confirm verifier account 16 and the preview funder's balance and exact
   10 USDC allowance. Preserve the original chain and manifests offline.
4. Use the [migration commands](INDEXER-RUNTIME.md) before starting workers.
   Apply migrations 007–011 for rankings, historical launches, V5 labels, spot prices and both
   policy versions. Provision the candidate binding in a fresh generation
   and physical schema. Run Ponder and the reader, then publish the
   canonical views at a verified head. Keep the old generation for recovery.
5. Compare the active policy and deployment in `fusion_app.route_execution`
   with the candidate. Check `fusion_app.route_target` and
   `fusion_app.resolve_route` for previously rejected ETH launches with
   current coverage. The scheduler creates fresh jobs keyed by policy,
   factory, executor and fork identity. Never copy old decisions, quotes or
   registrations into the new generation. Confirm fresh buy and reverse
   sale checks, then exercise explicit registration and a funded preview.
   A missing launch or a failed liquidity check must stay unavailable.
6. Recheck earlier vault balances and exits alongside a new mixed portfolio.
   Repeat after a restart. Record the pin, generation, transaction receipts,
   route results and restore evidence. A populated staging restore and a
   failed promotion rehearsal remain manual gates. Production cutover
   requires a separate manual decision. The local deployer targets only
   31337 and cannot deploy to Base mainnet.

Use the [recovery procedure](#abort-or-recover) if any check fails.
A deployment transaction itself changes the fork. Once writes occur,
preserve the actual chain and reconcile its records before resuming.

## Prepare the offline handoff

All paths below are on the deployment host. Keep secrets, manifests, backups
and rendered Compose files private. The deployment runner reads selected public
fields and sends the archive URL only through SSH stdin.

1. Reserve the maintenance window and ensure that no release or batch owns the
   lease. Record the previous image references, release directory, release
   pointers, frontend deployment ID and alias. Save the old deployment files
   and every role's environment **before** installing any new settings.
2. Close ingress and pause all application and operator writers. Complete the
   [offline valuation export](VALUATION-IMPORT.md) from a consistent copy of the old journal. Reconcile it against
   canonical logs and import only verified observations into the inactive
   generation. Preserve gaps, partial results and exact fractions. Compare
   counts, first observations and return windows. New installations skip the
   import. Keep the old data offline.
3. While the fork is quiet, record its validated public runtime and the
   independent chain evidence described below. Stop Anvil gracefully through
   the operator-controlled maintenance procedure. Check for a clean state
   flush. Save the full chain and cache, including the mnemonic, pin,
   deployment manifests, operator journals and batches. Keep the previous
   ingress certificates and all application data with this backup, including
   identity documents and any launcher operations records. Exclude Unix sockets.
4. Retire the stopped containers from the project without removing the named
   volumes. Keep the original release directory and `/opt/base-stock/current`
   unchanged. Confirm that no old process owns the wallet listener. Never run
   bootstrap or population over this checkpoint.
5. Stage the validated GHCR image locally by digest. Verify its
   `org.opencontainers.image.revision` label against the master commit for
   this dispatch. Restore the reviewed Anvil binary to
   `/opt/base-stock/bin/anvil`. Use the committed stage templates to provision
   `/opt/base-stock/env/stage/` with separate role credentials, including an
   existing mode-0600 `anvil.env` for the manual workflow to replace. Keep
   `db-bootstrap.env` empty after first installation and retain any installer
   credentials separately. Set `CHAIN_SCOPE_ID`, `INDEX_GENERATION_ID` and
   `DATABASE_SCHEMA=ponder_<indexGeneration>` in `compose.env`. Match the
   inactive import scope. Use the API and wallet hostnames in the workflow.
6. Use Compose project `fusion-lightsail` with the staged base, stage and
   ingress files. Provision the existing external volumes with that project
   prefix and the keys `chain`, `cache`, `binding`, `identity`, `runtime`,
   `operations`, `postgres_data` and `caddy_data`. The restored chain must
   contain nonempty `chain/state.json`, `chain/mnemonic`, `fork.json` and
   `indexed.json`. Restore the matching identity documents and any operations
   records, including `unresolved-registration.json` if present. Ensure the fork
   user 10002 can access the chain, cache and operations records and the API
   user 10001 can access the identity files. The permissions job sets mount-root
   ownership only.
7. Start PostgreSQL 16 on its private database network. Install roles once
   on a new database and run the migrations. Verify the recovered database,
   grants, inactive observations and a tested point-in-time recovery path.
   Leave only the healthy `postgres:16-bookworm` container in this project,
   with the other containers removed and their backups intact. Confirm space
   for the chain, cache, identity and operations archives and a database dump
   plus 20% and 1 GiB.
8. Create the following host directories under `/run/fusion/stage`. Use
   mode 0750 on each directory and allow the intended accounts to traverse
   the parent directories. Restore these volatile paths before recovery
   after a reboot.

| Directory | Directory owner | Contents |
| --- | --- | --- |
| `deployment` | 10001:11003 | Fusion creates `api.sock` with mode 0660. The host deployment probe drops to UID and GID 11003. |
| `preview` | root:11006 | `deployments` owned by root:11006 with mode 0640. Use the authorized Preview ID, or a comma-separated list of distinct IDs with no spaces and one optional final newline. |
| `approval` | root:11007 | If an operator supplies removal evidence, atomically rename the validated `removal` file into place with owner root:11007 and mode 0640. |

## Checkpoint contract

Use a root-owned directory `/opt/base-stock/cutover` with mode 0700. Write
three regular files owned by root:root with mode 0600. Keep a second copy in
protected offline storage.

- `legacy.tar` contains the complete previous release and settings, including
  archive members `deploy/Caddyfile`, `deploy/compose.yaml`,
  `env/stage/compose.env`, `env/stage/anvil.env`, `chain.tar` and `cache.tar`
  without a leading `./`. Include the ingress overlay, release override,
  previous role files, images or immutable references, prior app volumes,
  operator records and frontend identity needed to restore that release.
- `checkpoint.json` is one JSON object with exactly the fields in the table.
- `SHA256SUMS` is the output of `sha256sum checkpoint.json legacy.tar` run
  in this directory, in that order. Verify the files and rehearse extraction
  on an isolated host before switching.

| Field | Source |
| --- | --- |
| `sourceSha` | Full lowercase 40-digit commit SHA of the candidate. |
| `image` | `ghcr.io/investifi/base-stock-maxxing@sha256:<64 lowercase hex digits>` |
| `current` | Absolute previous release directory obtained by resolving `/opt/base-stock/current`. |
| `binarySha256` | Lowercase SHA-256 of the host Anvil binary, without a prefix. |
| `indexGeneration` | `g` and 1–37 lowercase hex digits matching the inactive generation and Compose settings. |
| `runtime` | Verified public runtime with version 1, pin, generation and the indexed V5 manifest with the deployed route policy (1 or 2). |
| `state` | Quiet fork evidence matching `AnvilState` in `scripts/deploy/staging-anvil-policy.mts`. |

Capture `state` from the private queue inside the fork namespace using the
read-only probes in `scripts/deploy/staging-anvil.mts`. Record
`chainId="0x7a69"`, `head={number,hash}`, `pinHash` and
`checkpointHash=head.hash`. For the runtime factory, hash the exact UTF-8
hex string returned by `eth_getCode`, including `0x`, as
`factoryCodeSha256` without a prefix. Record the decoded byte count as
`factoryCodeSize`. For the first 20 addresses in `eth_accounts` order,
record `accounts` as objects with `address`, `eth` from `eth_getBalance`
and `usdc` from the settlement token's `balanceOf` call. Use canonical
hex quantities for ETH and block numbers and full 32-byte words for USDC.
At least one account must have gas and 5 USDC. Recheck the head after
sampling. Discard the evidence if the quiet head moved.

## Switch and verify

Dispatch the manual workflow once. It checks the archive and candidate
identity, locks the host and writes a release under
`/opt/base-stock/releases/<sha>-anvil-<run>-<attempt>`. Its private
`/opt/base-stock/backups/anvil-<run>-<attempt>` holds one matched backup
from the stopped writers. The workflow verifies `SHA256SUMS` for `chain.tar`,
`cache.tar`, `identity.tar`, `operations.tar`, `postgres.sql` from `pg_dumpall`,
`anvil.env` and `compose.env`. The archives exclude Unix sockets. Preserve
the separately sealed legacy archive.

The launcher starts alone. The workflow compares pin, factory code, canonical
checkpoint and all account balances. It provisions a new binding, starts the
reader and Ponder, publishes verified SQL views and starts Fusion. The host
probe checks runtime and health on the deployment socket. The separate fork
probe compares chain ID and checkpoint through private loopback and the
restricted wallet. Only then does Caddy start. HTTPS must reject unauthenticated
API health with 401, and the public wallet must serve the expected chain and
checkpoint. The workflow commits the release pointers after those checks.

Keep the maintenance window in effect. Confirm the approved Preview can load
authenticated product data, verify HTTP and SQL generation agreement, check
the private verifier and removal evidence separately, and reconcile preserved
vaults, holdings, observations and exits. Use the coordinated staging release
for Preview promotion and final alias smoke checks. It authorizes both previous
and candidate IDs during handover and atomically narrows the file to the
candidate with a verified SIGHUP reload. Restore ordinary traffic only after
all checks pass.

## Abort or recover

- Before the first switch, retain the untouched old release. If maintenance
  already stopped it, restore the **entire matched release** under operator
  control. Extract the verified archive into a clean directory, reinstate its
  exact images, Compose files, Caddyfile, all environment files, original
  chain, cache, application volumes (including identity and any operations
  records), certificates, journals, frontend alias and authorization together.
  Ensure the new listener is offline first.
  Validate the original checkpoint and both HTTPS origins before reopening.
- After candidate startup, a failed verification closes candidate ingress and
  keeps the deployment lease. Keep external traffic blocked even if the runner
  lost its connection. Inspect the release `phase`, lease owner, pointers,
  container identities, actual fork head and both backup checksum sets.
  Never delete a lease while the owner or a writer is active.
- To recover an indexed checkpoint before any new writes, stop all writers
  and verify all seven files above against the same run's `SHA256SUMS`.
  Restore the four archives into clean matching volumes with original
  ownership and permissions, together with the matching PostgreSQL dump,
  grants, release and settings. Never restore socket files. Let the listeners
  recreate them. Preserve `operations/unresolved-registration.json` whenever
  present, even if truncated. Verify UID 10002 and mode 0600. Follow the
  [receipt reconciliation procedure](INDEXER-RUNTIME.md#restart-after-an-uncertain-registration)
  before resuming registrations.
- After new writes, preserve those writes and the actual fork. Recover the
  matching PostgreSQL point, identity documents and operations records,
  reconcile later changes and rebuild from retained receipts and logs in a
  fresh generation, or fix forward. A stale
  database or frontend pointer cannot restore a fork. Keep writes disabled
  for unresolved gaps. Recheck grants, leases, canonical observations,
  generation, private status access and authenticated smoke checks before
  releasing the maintenance window or retiring a failed lease.
- Subsequent manual node restarts allocate a fresh generation and schema from
  the workflow transaction. A failed stop requires operator verification
  because the next process may have a different instance ID. Only a failure
  before stopping the healthy original node can resume its old dependents.
  Recovery of detached Ponder and reader processes leaves the serving fork,
  API, database and Caddy in place.

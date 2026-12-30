# Lightsail staging deployment access

This runbook covers the indexed staging release in
[deploy-lightsail.yml](../../.github/workflows/deploy-lightsail.yml).
**The first switch is manual.** Follow [Indexed staging cutover](INDEXER-CUTOVER.md)
before relying on ordinary releases. Their preflight refuses an incomplete or
legacy deployment. A populated, pruned restore and rollback on an isolated copy
remain outstanding. The repository describes the candidate and makes no claim
that the running host has switched.

## Coordinated release sequence

A validated master push in `investifi/base-stock-maxxing` calls the reusable
workflow. GitHub-hosted Ubuntu 24.04 runners build the image, prepare the
frontend and run the browser checks. The
[coordinator](../../scripts/deploy/staging-release.mts) serializes handover with
manual maintenance using the non-cancelling `fusion-staging-release` group.

1. Download the current attempt's validated `release-image-<attempt>`, check
   the OCI commit label and publish to GHCR. Select the immutable
   `ghcr.io/investifi/base-stock-maxxing@sha256:...` digest.
2. Open a short SSH session for read-only preflight. Verify the
   [six-service topology](../../scripts/deploy/staging-policy.mts), image and
   binary identities, mounts, host bindings, Preview authorization, runtime
   and index generations, pin, canonical checkpoint and both HTTPS origins.
   Close SSH before building the frontend.
3. Upload a Vercel Preview candidate with the verified origins, matching
   commit and staging metadata. Keep the current alias in place.
4. Recheck preflight and acquire the host lease. Save the previous rendered
   Compose configuration and image IDs privately. Pull the candidate by digest
   with the job's short-lived registry credential, verify the image revision
   and remove the credential.
5. Stop `backend`, `reader` and `ponder` with a 90-second grace period. Authorize
   the previous and candidate Preview IDs. Run `migrate`, recreate the reader
   and Ponder from the candidate, run `publish` and recreate Fusion. Check
   application images, Preview IDs, preserved services, coverage and ingress.
   This single-host replacement briefly interrupts service. Only migrations
   and view changes compatible with the existing generation **and** previous
   application may use this path.
6. Check candidate HTTP, config and read-only RPC, move
   `fusion-stg.vercel.app` to the candidate and check the exact alias on
   desktop and mobile. Staging uses Vercel's Preview target throughout.
7. Atomically replace `/run/fusion/stage/preview/deployments` with the
   candidate ID alone. Signal Fusion with SIGHUP, require a fresh
   `fusion.preview.reloaded` event and repeat host and alias checks. Only
   then advance the release pointers and record the commit.
8. A separate workflow step appends a [demo batch](#demo-batch-per-release)
   when needed. Its failure leaves the committed application in service.

## Persistent runtime and configuration

The project is `fusion-lightsail`. The release override binds existing external
volumes with that prefix and the keys `chain`, `cache`, `postgres_data`,
`identity`, `binding`, `runtime`, `operations` and `caddy_data`. A missing or
remapped volume blocks release. Preserve the protected role settings,
operation records and identity documents with matching chain and database
backups. Monitor CPU, memory, disk usage and database connections on the
4 GB host.

An ordinary release preserves Anvil, PostgreSQL and Caddy, including container
ID, image ID, start time and restart count. The mounted Anvil binary, runtime
generation, index generation and pin must stay fixed. New blocks are allowed
only while the previous checkpoint remains canonical. Compose commands name
the target services and use `--no-deps` during replacement. Never run fresh
initialization, reset the fork, delete volumes or build images on the host.

### Demo batch per release

After the release is committed, the next workflow step runs
`staging-release.mts populate`. It first decides whether a batch is needed. It
finds the newest completed batch journal whose end block is still on this fork,
and lists the files that changed between that commit and this one.
[`batch-selection.mts`](../../scripts/deploy/batch-selection.mts) counts
`contracts/`, `scripts/contracts/`, `scripts/demo/` and the few data files that
decide what a batch mints, including the stock pools and demo artwork. Backend, UI
and shared code alone don't count. The comparison starts from the last completed
batch rather than the previous release, so a skipped or failed batch never hides
a change that still needs one. If no completed batch is found, or the commits
can't be compared, the batch runs. The step logs `running` or `skipped` with the
reason, and a skipped batch passes.

When a batch is needed, the step takes the host lease again, rechecks the preserved Anvil, PostgreSQL and Caddy
containers, and runs `bootstrap.cjs --batch <sha>` from the candidate image in
Anvil's network namespace (`--profile jobs run --rm --no-deps`, at most 45
minutes). The job verifies the existing deployment, tops up the public demo
wallets to their initial USDC and gas allocation, then appends 96 originals
and 17 active curated portfolios named `D<sha4><serial>` / `… · r<sha7>`. Curated serials
remain `96 + recipe ID`, with gaps for retired recipes. Keep a mismatched
signed journal paused for recovery with its original revision. The job reads
configuration, artwork and simulations through the stable frontend alias and
requires that alias to advertise the configured wallet origin. Its journal is
`/demo/batches/<sha>/batch.json` on the chain volume, so a rerun for the same
commit resumes and never mints a second batch. A commit whose first four hex
digits match an earlier batch is refused (`BATCH_SYMBOL_COLLISION`).

Each run that reached its journal then writes `/demo/batches/<sha>/manifest.json`
(versioned, 0600): start/end time, block range and, per token, symbol, name,
vault, creator, constituents, check status, gas, fees and verified USDC spend.
It is derived only from the journal, the launch records and the receipts of
the journaled transactions; values the evidence lacks are explicit `none`. A
batch that stopped early gets a `partial` manifest with its phase and stop code.
No manifest is written when the start block is no longer canonical.

The job log stays in the release directory (`populate.log`, 0600). Only its
last non-empty line, the outcome, leaves the host, as a `staging-populate` evidence record in
the batch step's log, including the manifest summary (launch counts by status, gas,
fee and spend totals with the number of unknown values, block range) or the
code for why no manifest was written. [MANUAL-STAGING.md](MANUAL-STAGING.md#demo-batches)
shows how to read the manifests on the host. A failed or interrupted batch never rolls back the committed
application. The lease is released (stopping a leftover job) by the batch step
or by the recovery step, which runs whatever the outcome of the steps before it.

The step that failed tells an operator what broke:

| Failed step | Staging | Log |
| --- | --- | --- |
| Replace application containers, activate frontend and verify the release | The rollback or the recovery step restores the previous release. No batch runs. | `release.log` |
| Append the demo batch to the deployed release | This commit is deployed and verified. The error `Demo batch failed` names the commit and a stable code. | `batch.log` |

Both logs are in the `staging-release-<attempt>` artifact. There is one
exception: if the connection drops while the host commits, the release step can
fail although the commit was recorded. Recovery then keeps the new release.

### Fixed HTTPS ingress

[Caddy](../../deploy/Caddyfile) publishes TCP 80 and 443 in its own namespace.
The [ingress overlay](../../deploy/compose.ingress.yaml) pins its image by
digest and stores certificates in `fusion-lightsail_caddy_data`. Preflight
rejects unexpected containers, ports, network assignments or mounts.

| Origin | Destination | Access |
| --- | --- | --- |
| `https://api-stg.jitterlabs.xyz` | `backend:3001` | Fusion authenticates Vercel Preview OIDC and the exact deployment ID. |
| `https://rpc-stg.jitterlabs.xyz` | `anvil:8546` | The launcher permits bounded reads and individual signed 31337 submissions. Browser CORS is limited to `https://explorer.ethui.dev`. |

The private Caddy listener on `jwks` accepts only `GET /.well-known/jwks`
on port 9081 to fetch the issuer's public keys. It strips request headers.
Fusion has no wallet or node network access. Ponder and the reader share
Anvil's network namespace for the private queue on 8545. Keep that queue,
raw Anvil on 18567, Ponder SQL and PostgreSQL off public interfaces.
Use the [separate private sockets](INDEXER-RUNTIME.md#private-unix-sockets)
for status and operations. Host probes use the deployment socket for
runtime and health, then check the chain separately inside the fork
namespace. Public API health must return 401 without authentication.
The restricted wallet must report the same chain and checkpoint.

The workflows supply `STAGING_BACKEND_ORIGIN` and `STAGING_WALLET_RPC_ORIGIN`.
Match the [stage role templates](../../deploy/env/stage/) to the
[host bindings](MANUAL-STAGING.md#reachability). Releases upload the base,
stage and ingress Compose files and Caddyfile. Ingress changes take effect
through operator maintenance.

### Bounded Base history

Keep `PONDER_BASE_RPC_URL` in Ponder's protected settings only. This
read-only archive credential is separate from Anvil's upstream key.
Scanning Base through the fork exhausted its memory on 23 December 2026.
Ponder resolves the [launch interval](CLANKER-INDEX.md#index-start-block)
from the pin timestamp and `CLANKER_BACKFILL_HOURS` (one by default).
Set the hours in `compose.env` for the launcher and Ponder. A window change
requires a manual `config` restart and a new index generation.
Base coverage ends at the pin. Execution history follows the local fork.
Check both streams, route progress, upstream usage and recovery before
opening traffic. A complete interval with zero eligible tokens is valid.

## Manual Anvil restart

Use [Restart staging Anvil](../../.github/workflows/staging-anvil.yml) on
`master`. This workflow owns the Anvil lifecycle, Caddy replacement and
installation of `anvil.env` from `STAGING_BASE_FORK_UPSTREAM_RPC_URL`
over SSH stdin. The same AWS role and temporary ingress rules apply.
Review the [restart policy](../../scripts/deploy/staging-anvil-policy.mts)
before dispatch.

| Reason | When to use it |
| --- | --- |
| `cutover` | First transition only. Requires the sealed offline checkpoint and a healthy PostgreSQL container as the only project container. Follow the [cutover runbook](INDEXER-CUTOVER.md). |
| `upstream` | The rendered Anvil environment has changed and the binary is unchanged. |
| `config` | Apply reviewed configuration or ingress changes with the existing Anvil image and binary. |
| `version` | The mounted binary or image differs. Install any reviewed replacement binary on the host first. Anvil uses the current application image. |
| `recover` | Anvil stopped or private chain clients detached. See [recovery](#reason-recover). |

For `upstream`, `config` and `version`, begin with healthy indexed services.

1. Check the lease, release pointer, existing mounts, settings, binary,
   runtime and origins. Verify 31337, pin, factory code and funded accounts.
   Reserve space for the chain, cache, identity and operations volumes
   and the database plus 20% and 1 GiB.
2. Acquire the lease, stage reviewed files in
   `/opt/base-stock/releases/<sha>-anvil-<run>-<attempt>`, pin the local
   image IDs and verify the Caddy image and configuration.
3. Stop Caddy (30 seconds), then Fusion, Ponder and the reader (90 seconds).
   Confirm the quiet fork still contains the preflight checkpoint.
   Allow Anvil 120 seconds to flush state. Require exit code 0 or 143
   without an OOM kill.
4. Archive the chain, cache, identity and operations volumes together,
   including any `operations/unresolved-registration.json` and excluding
   Unix sockets. Save the previous `anvil.env` and `compose.env` and a
   `pg_dumpall` export including role grants. Verify
   `SHA256SUMS` in `/opt/base-stock/backups/anvil-<run>-<attempt>`.
   These sensitive backups stay in mode-0700 directories. They are not
   automatically pruned. Maintain separate protected backups and tested
   point-in-time recovery for writes after the dump.
5. Install the updated role file, allocate a new index generation and
   matching Ponder schema, run permissions and migrations and start Anvil
   alone. Compare the canonical checkpoint, pin, factory code and all
   20 test account balances with the quiet evidence.
6. Provision the new binding, start the reader and Ponder, publish verified
   views and start Fusion. Verify runtime, index generation and checkpoint
   before opening Caddy. Recheck PostgreSQL identity, topology, Preview
   IDs and HTTPS on both origins. Verification allows up to ten minutes
   for certificate issuance. On success advance `previous` and `current`
   and release the lease.

If quiescence fails before Anvil stops, the workflow can resume the previous
dependents in reverse order with Caddy last. Once stopping Anvil has begun,
a failed restart of a serving node requires operator verification. The
workflow keeps the lease on a manual recovery path and attempts to close
candidate ingress after startup. Keep traffic blocked externally. Check
`phase`, process identities, actual fork history, protected settings and both
backup generations before deciding how to [recover](INDEXER-CUTOVER.md#abort-or-recover).
A cancelled runner may also leave a lease. Never remove one while its
owner or a writer is active.

### No automatic Anvil restart

The [stage overlay](../../deploy/compose.stage.yaml) sets `restart: "no"` on
Anvil. The other five long-running services use `unless-stopped`. A host
reboot, crash or OOM kill can therefore leave the fork unavailable until
an operator recovers it. Restore the [volatile host directories](INDEXER-CUTOVER.md#prepare-the-offline-handoff)
and their permissions after a reboot. A normal release refuses an unhealthy
stack. The [restart guard](../../tests/ci/anvil-restart-guard.test.mts)
checks the policy and lifecycle commands. Deployment tests also inspect
rendered commands where shell variables determine the target.

### Reason `recover`

The [recovery policy](../../scripts/deploy/staging-anvil-recover-policy.mts)
accepts two states.

- **Stopped Anvil.** Record exit code, OOM status, timestamps, restart count,
  error and the last 200 sanitized log lines in `restart.log`. The mounted
  `/opt/base-stock/bin/anvil` must be unchanged since the container last
  started. A changed file causes `UNREVIEWED_ANVIL_VERSION_CHANGE`. Confirm
  Anvil is still stopped, back up existing state and follow the restart
  procedure with a fresh generation. No quiet pre-crash probe is available.
  Verify the new runtime, chain, pin, factory and funding before Caddy
  starts. A crash can lose writes since the last state save. Reconcile
  retained receipts, application data and journals before resuming writes.
- **Detached reader or Ponder.** With healthy Anvil, compare the network
  namespace inodes of the processes. A stopped client also counts as
  detached. Verify the clients belong to the current release, then recreate
  both clients alone. Keep Anvil, Fusion, PostgreSQL, Caddy and the release
  pointers unchanged. Check Anvil identity at every mutating step and verify
  topology, runtime and both origins. A changed Anvil produces
  `ANVIL_CHANGED_DURING_RECOVERY`.

A running unhealthy node produces `RECOVER_ANVIL_UNHEALTHY`. A healthy node
with attached clients yields `RECOVER_NOT_NEEDED`. Inspect unrelated service
failures separately.

## Transaction and rollback evidence

Each run/attempt owns `/opt/base-stock/deployment.active` and a unique
`/opt/base-stock/releases/<full-sha>-<run>-<attempt>` directory. Mutating phases
also take `deployment.lock`. The durable phase file distinguishes preparation,
application replacement, Preview authorization, commit and rollback. An active
lease from another run is never overwritten.

Ordinary failures restore the previous frontend alias, then recreate the actual
previous reader, Ponder and Fusion images from the private rendered Compose
snapshot and restore the exact previous allowlist. This path reruns compatible
migrations and publication. It cannot undo an incompatible database migration,
a generation switch or a fork write. Rollback checks ownership, the current
release pointer and preserved container identities before mutation, and verifies
old image IDs and runtime readiness before marking completion. Keeping a
symlink alone is not considered rollback. A frontend alias changed by a third
party is not overwritten silently; recovery reports that conflict.

An `always()` recovery step rechecks the durable phase after a failed, cancelled
or interrupted coordinator. A committed transaction is not automatically rolled
back because of a lost final SSH response. Recovery failures remain job failures.
The job leaves a separate budget for recovery and SSH cleanup; forced runner
loss can still require the operator recovery described below.

The uploaded handoff contains only explicitly parsed public/runtime metadata:
commit, image digest, container IDs, selected selectors, mount names, HTTPS
origins, authorized deployment IDs, public contract manifest, generation and
checkpoint. Raw Docker inspect output, complete env files, registry login data,
SSH credentials and rendered Compose documents are never uploaded. The latter
remain mode-`0600` files inside the private host release directory. Child output
and caught exceptions are captured privately and reduced to stable error codes.

The meaningful release regressions run on GitHub: state/identity boundary cases,
failure injection at every coordinator phase, alias-before-container rollback
ordering, actual host-command generation, and shell syntax checks without live
vendor access. Record Vercel, SSH and registry
evidence from an actual indexed release separately.

## AWS identity

- Account: `982030430321`
- Region: `ap-northeast-1`
- Instance: `fusion-staging-tokyo`
- Role: `arn:aws:iam::982030430321:role/fusion-staging-github-deploy`
- Inline policy: `FusionStagingLightsailDeploy`
- OpenID Connect provider: `token.actions.githubusercontent.com`
- Audience: `sts.amazonaws.com`
- Subject: `repo:investifi@375484501/base-stock-maxxing@1488484666:ref:refs/heads/master`
  (the repository uses GitHub's immutable OIDC subject: owner and repository IDs are part of it)

The role trust accepts the exact master branch subject. Do not add a GitHub
`environment:` to the AWS deployment job: GitHub's default subject then changes
to an environment subject, and this role intentionally rejects it. Feature PR
jobs cannot assume this role. If this convention changes, update and review the
trust deliberately rather than introducing a wildcard subject.

The role was bootstrapped separately from the host Terraform deployment. Import
the role and inline policy into the existing infrastructure state before asking
Terraform to own them; do not recreate or replace the running host to adopt the
role. The reviewed [trust policy](../../infra/aws/lightsail/github-deploy/trust.json) and
[permissions policy](../../infra/aws/lightsail/github-deploy/policy.json) record the
bootstrap configuration.

The identity policy grants these permitted actions on the exact instance ARN, with
its `Project=Fusion` and `Environment=staging` tags and the Tokyo region required:

- `lightsail:GetInstanceAccessDetails`
- `lightsail:OpenInstancePublicPorts`
- `lightsail:CloseInstancePublicPorts`

`lightsail:GetInstancePortStates` requires `Resource: "*"` because AWS does not
support resource-level scoping for that read; the policy limits it to Tokyo.
No persistent AWS access key or SSH private-key secret is required.

## SSH transport contract

`scripts/deploy/lightsail-access.mts open` performs these operations:

1. Read the runner's IPv4 address over HTTPS and read the current firewall rules.
2. Request temporary SSH credentials and the instance's public host keys from
   the authenticated Lightsail API. Check instance identity, protocol, key
   fields and the certificate's validity interval using privately captured
   `ssh-keygen -L` output. The API's `expiresAt` field is optional.
3. Record the run/attempt owner, current rules and exact runner `/32` before
   creating session credential files or changing the firewall. Log only this
   non-secret lease metadata for recovery.
4. Create private temporary files under `RUNNER_TEMP`: directory mode `0700`,
   credential/configuration files mode `0600`. The key and certificate are never
   written to logs, command arguments, GitHub outputs or deployment artifacts.
5. Add TCP 22 for that `/32` if absent. Verify all previous sources, IPv6 rules
   and the `lightsail-connect` browser SSH alias remain present.
6. Establish a strictly verified SSH connection. `known_hosts` comes from the
   Lightsail API, with any returned SHA-256 fingerprints checked. No
   `ssh-keyscan` trust, `StrictHostKeyChecking=no` or trust-on-first-use fallback
   is used. Subsequent SSH/SCP commands reuse the local control socket.

The first transport session follows validation and image publication and only
captures the preflight handoff. The second session follows frontend candidate
creation and carries the coordinated rollout. Each session closes its own
temporary ingress. The transport does not reset the fork, change its generation
or restart Caddy.

## Certificate validity

The live SSH access preflight on 21 December 2026 returned a certificate but no
`expiresAt` field. AWS documents that timestamp as optional. The certificate's
own finite validity interval therefore supplies the required expiry; the helper
never substitutes an assumed credential lifetime.

The inspection adapter writes the certificate to a mode-`0600` file inside an
owned mode-`0700` temporary directory. It captures `ssh-keygen -L -f <file>` output
with `TZ=UTC` and `LC_ALL=C`, and removes the temporary directory on success or
failure before any firewall change. Raw command output, certificates and caught
subprocess exceptions are never logged or uploaded; inspection and cleanup
failures return stable error codes.

The parser accepts a finite `from ... to ...` interval, or `before ...` with an
explicit start of zero. It rejects malformed or impossible dates, ambiguous
output, unbounded validity, future start times, expired certificates, and less
than 30 seconds of remaining validity. If AWS also returns `expiresAt`, that
timestamp must be valid and the earlier API/certificate deadline is used. The
helper checks that at least 30 seconds remain again immediately before SSH
authentication. SSH still performs its normal certificate authentication.

## Verified firewall request shape

AWS documents `OpenInstancePublicPorts` as adding access without closing existing
ports, while `PutInstancePublicPorts` closes currently open ports omitted from
its request. Both opening and closing the runner's access use only
`{ fromPort: 22, toPort: 22, protocol: "tcp", cidrs: [runnerCidr] }`.
The optional `ipv6Cidrs` and `cidrListAliases` fields are omitted.

A read-only CloudTrail review on 21 December 2026 found three successful TCP 22
`/32` open/close pairs for this instance. All six requests omitted those optional
fields. One earlier `PutInstancePublicPorts` request established the
`lightsail-connect` alias, with no later replacement request; the subsequent
`GetInstancePortStates` response still contained that alias and no public CIDRs.
This is historical evidence for the omitted-field request shape. It does not
establish the behavior of explicitly empty arrays or replace the helper's
before/after checks that every original source remains present.

## Workflow cleanup

Use one serialized staging deployment group with `cancel-in-progress: false`.
An `if: always()` step calls `lightsail-access.mts close` with the same instance,
region, state directory and run/attempt identity, including when opening access
was cancelled after a partial lease creation.

The close command removes only the exact `/32` that this run added. A matching
rule present before the run is never claimed or removed. It verifies the
original rules survived, closes the SSH control connection and deletes its local
credential files even if an AWS cleanup request fails. Failures remain failures;
do not use `continue-on-error` for cleanup.

Never use `PutInstancePublicPorts` to replace the whole firewall, and never close
TCP 22 without supplying the owned source CIDR. Those operations could remove
the operator's access or unrelated rules.

## Recovery after a failed or terminated runner

Ordinary job failures use the cleanup step. Hard runner loss or forced platform
termination can prevent any cleanup step from executing. Temporary SSH
credentials expire, but the firewall `/32` itself has no TTL.

If a cleanup check fails or a job disappears while deploying:

1. Find the exact instance and `/32` in that run's SSH lease log.
2. Confirm that the owning run is no longer using the connection.
3. Read `GetInstancePortStates` and remove only that run's TCP 22 `/32` with
   `CloseInstancePublicPorts`. Preserve other CIDRs and `lightsail-connect`.
4. Inspect release identity, running image digest and health before rerunning
   deployment. Ending SSH does not prove that the remote rollout completed or
   rolled back.

## Permission boundary and future SSM adoption

Lightsail does not expose IAM condition keys for requested ports or source CIDRs.
The role can change ports on the one staging instance; the reviewed deployment
helper enforces the narrower TCP 22 `/32` behavior. Master review and isolation
of deployment credentials from PR code are therefore part of the boundary.

An SSM-managed node would remove per-deployment ingress changes and their
cleanup risk. It requires one-time host enrollment, which is not needed for the
temporary SSH route. Adopt SSM later if eliminating firewall writes is worth the
additional agent bootstrap and operation. Do not maintain two unattended
deployment transports without a clear owner.

## References

- [Temporary access response](https://docs.aws.amazon.com/lightsail/2016-11-28/api-reference/API_InstanceAccessDetails.html)
- [OpenSSH certificate inspection](https://man.openbsd.org/ssh-keygen.1)
- [OpenSSH validity interval formatting](https://github.com/openssh/openssh-portable/blob/master/sshkey.c)
- [OpenSSH timestamp formatting](https://github.com/openssh/openssh-portable/blob/master/misc.c)
- [Host key response](https://docs.aws.amazon.com/lightsail/2016-11-28/api-reference/API_HostKeyAttributes.html)
- [Open firewall sources](https://docs.aws.amazon.com/lightsail/2016-11-28/api-reference/API_OpenInstancePublicPorts.html)
- [Close firewall sources](https://docs.aws.amazon.com/lightsail/2016-11-28/api-reference/API_CloseInstancePublicPorts.html)
- [Additive open versus replacement behavior](https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/Lightsail.html#putInstancePublicPorts-property)
- [Lightsail IAM action/resource support](https://docs.aws.amazon.com/service-authorization/latest/reference/list_lightsail.html)

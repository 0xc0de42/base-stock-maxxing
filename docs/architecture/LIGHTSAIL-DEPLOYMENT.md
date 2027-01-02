# Lightsail staging deployment access

This runbook covers the indexed staging release in
[deploy-lightsail.yml](../../.github/workflows/deploy-lightsail.yml).
**The first installation is manual.** Use a [fresh installation](#fresh-installation)
on an empty host or the [indexed cutover](INDEXER-CUTOVER.md) for an existing
fork. Ordinary releases refuse any host that does not already run the complete
topology below, so merging this policy blocks releases to a host that has not
switched. No live host has run it yet.

## Coordinated release sequence

A validated master push in `investifi/base-stock-maxxing` calls the reusable
workflow. GitHub-hosted Ubuntu 24.04 runners build the image and run the browser
checks. No step uses Vercel. The
[coordinator](../../scripts/deploy/staging-release.mts) serializes handover with
manual maintenance using the non-cancelling `fusion-staging-release` group.

1. Download the current attempt's validated `release-image-<attempt>`, check
   the OCI commit label and publish to GHCR. Select the immutable
   `ghcr.io/investifi/base-stock-maxxing@sha256:...` digest.
2. Open a short SSH session for read-only preflight. Verify the
   [seven-service topology](../../scripts/deploy/staging-policy.mts), image and
   binary identities, mounts, host bindings, service credential, runtime
   and index generations, pin, canonical checkpoint and both HTTPS origins.
   Close SSH afterwards.
3. Recheck preflight and acquire the host lease. Save the previous rendered
   Compose configuration and image IDs privately. Pull the candidate by digest
   with the job's short-lived registry credential, verify the image revision
   and remove the credential. Copy the boot coordinator out of the image.
4. Stop `frontend`, `backend`, `reader` and `ponder` with a 90-second grace
   period. Run `migrate`, recreate Ponder and publish the verified views.
   Recreate the reader only after publication commits so its queries cannot
   deadlock with view replacement. Issue a new [service credential](#service-credential), then
   recreate Fusion and Next.js. This single-host replacement briefly interrupts
   service. Only migrations and view changes compatible with the existing
   generation **and** previous application may use this path.
5. Verify application images, the credential's release, preserved services,
   coverage and both origins. Then run the
   [smoke check](../../scripts/ci/staging-smoke.mts) from the runner: HTTP,
   configuration, health, read-only RPC and the page on desktop and mobile.
6. Advance the release pointers, record the commit and hand shutdown to the
   [boot unit](#boot-unit-warnings). Any failure before the commit restores the previous containers.
7. A separate workflow step appends this commit's [demo batch](#demo-batch-per-release).
   Its failure leaves the committed application in service.

## Fresh installation

[`staging-initialize.mts`](../../scripts/deploy/staging-initialize.mts) installs
staging on an empty host. An operator runs it. No workflow, release or boot does.
It has been tested against a simulated host only.

For the first master build, leave `STAGING_LIGHTSAIL_INSTANCE` unset and set
the repository variable `STAGING_INITIAL_INSTALL=true`. Validate publishes the image
and records its digest in the manual installation summary without opening SSH.
Freeze other merges during installation. After acceptance set `STAGING_LIGHTSAIL_INSTANCE`
to the serving host and delete `STAGING_INITIAL_INSTALL`. A selected host always
takes the normal release path. Missing both settings fails before AWS access.

Prepare the host first:

- [Host setup](../../infra/aws/lightsail/README.md#replacement-host) completed,
  so `/opt/base-stock/host-setup.json` exists.
- The [reviewed Anvil binary](../../scripts/demo/base-anvil.cts) at
  `/opt/base-stock/bin/anvil`, executable. The installer checks its digest.
- An SSH configuration with a verified host key for the alias `fusion-staging`.
- A clean checkout of the master commit whose image passed `Validate`.

Supply the secrets through the environment, never as arguments:

| Variable | Value |
| --- | --- |
| `FUSION_SSH_CONFIG` | Absolute path of the SSH configuration |
| `RELEASE_IMAGE` | `ghcr.io/investifi/base-stock-maxxing@sha256:…` built from that commit |
| `STAGING_APP_ORIGIN`, `STAGING_WALLET_RPC_ORIGIN` | The origins in [deploy-lightsail.yml](../../.github/workflows/deploy-lightsail.yml) |
| `STAGING_BASE_FORK_UPSTREAM_RPC_URL` | Anvil's archive URL |
| `STAGING_PONDER_BASE_RPC_URL` | The existing read-only `https://base-rpc.publicnode.com` or a separate Alchemy archive for Ponder |
| `GHCR_TOKEN`, `GITHUB_ACTOR` | Registry login that can read the image |

```sh
node --import ./scripts/register.mjs scripts/deploy/staging-initialize.mts install <full-sha>
node --import ./scripts/register.mjs scripts/deploy/staging-initialize.mts populate <full-sha>
```

`install` runs these steps under the deployment lease:

1. Refuse the host unless it has no lease, release, project container, volume,
   role setting or shutdown record. The command that takes the lease checks again.
2. Upload the deploy files and pull the images.
3. Write the role settings with five new database passwords over SSH stdin, then
   create the volumes.
4. Install the database roles, delete `db-bootstrap.env` and run the migrations.
5. Record the [staging pin](MANUAL-STAGING.md#deployment-history), start Anvil,
   deploy the contracts and fund the accounts.
6. Index, publish, issue the credential and start Fusion and Next.js.
   Allow up to 20 minutes for a cold Ponder backfill. The installer waits for readiness.
7. Check the pin, funding, coverage, private API and application configuration
   from inside the host. Only then start Caddy.
8. Write `installation.json` in the release directory with the commit, image IDs,
   pin, seed inputs and contracts, then commit the release. Compare this file
   between two installations. Equal inputs have the same `seed.identity`.

It does not use public DNS, so it also works before the address moves. Until then
Caddy cannot obtain certificates. If it is still waiting after the
[traffic switch](AWS-LIGHTSAIL.md#traffic-switch), restart its container.

`populate` appends the commit's demo batch once both public origins reach this
host. Run it again after a failure. The journal resumes the same batch. After a lost
connection, `stop-populate <full-sha>` stops the job and releases its lease.

### Unfinished installation

A failure before step 3 is withdrawn and `install` can run again. A later failure
stops Caddy, marks the release `failed` and keeps the lease. Nothing is deleted or
retried, and `install` keeps refusing the host.

1. Read the release directory's `phase` and, for a contract failure,
   `bootstrap.log`. Check that no project job is still running.
2. If the host holds nothing worth keeping, remove this installation by hand: its
   containers, every `fusion-lightsail_*` volume, the files in
   `/opt/base-stock/env/stage` and finally `/opt/base-stock/deployment.active`.
   Confirm the host name first. The same commands destroy a serving fork.
3. Start `install` again.

If `install` lost its connection while committing, `current` may already point to
the new release with phase `committed` and no lease. That installation is complete.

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
`staging-release.mts populate`. Every deployed commit appends one batch to the
running fork, whatever it changed. The step first checks that Anvil runs with a
history limit, because a batch would run an unbounded node out of memory. If not, it
logs `blocked`, fails with `DEMO_BATCH_BLOCKED` and leaves the release deployed.

The step then takes the host lease again, rechecks the preserved Anvil, PostgreSQL and Caddy
containers, and runs `bootstrap.cjs --batch <sha>` from the candidate image in
Anvil's network namespace (`--profile jobs run --rm --no-deps`, at most 45
minutes). The job verifies the existing deployment, tops up the public demo
wallets to their initial USDC and gas allocation, then appends 96 originals
and 17 active curated portfolios named `D<sha4><serial>` / `… · r<sha7>`. Curated serials
remain `96 + recipe ID`, with gaps for retired recipes. Keep a mismatched
signed journal paused for recovery with its original revision. The job reads
configuration, artwork and simulations through the public application origin and
requires it to advertise the configured wallet origin. Its journal is
`/demo/batches/<sha>/batch.json` on the chain volume, so a rerun for the same
commit resumes and never mints a second batch. A commit whose first four hex
digits match an earlier batch is refused (`BATCH_SYMBOL_COLLISION`).

Before its first write, the job [pauses public wallet submissions](FORK-RUNTIME.md#pausing-public-submissions)
and waits for those already sent. Reads continue. Submissions reopen when the last
phase ends, or when the job stops for any reason. An Anvil started by a release without
this gate can't pause them: the batch then writes nothing and fails with
`BATCH_WALLET_GATE_UNAVAILABLE`. Run **Restart staging Anvil** with reason `version`,
then rerun the batch step.

Each run that reached its journal then writes `/demo/batches/<sha>/manifest.json`
(versioned, 0600): start/end time, block range and, per token, symbol, name,
vault, creator, constituents, check status, gas, fees and verified USDC spend.
It is derived only from the journal, the launch records and the receipts of
the journaled transactions; values the evidence lacks are explicit `none`. A
batch that stopped early gets a `partial` manifest with its phase and stop code.
No manifest is written when the start block is no longer canonical.

An unavailable index at the start of the originals phase uses the bounded journal retry. A mismatched configured deployment remains a hard failure.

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
| Replace application containers and verify the release | The rollback or the recovery step restores the previous release. No batch runs. | `release.log` |
| Append the demo batch to the deployed release | This commit is deployed and verified. The error `Demo batch failed` or `Demo batch blocked` names the commit and a stable code. | `batch.log` |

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
| `https://fusion.jitterlabs.xyz` | `web:3000` | The public Next.js application. Caddy drops any `Authorization` header from visitors. |
| `https://rpc-stg.jitterlabs.xyz` | `anvil:8546` | The launcher permits bounded reads and individual signed 31337 submissions, which pause while a demo batch writes. Browser CORS is limited to `https://explorer.ethui.dev`. |

Fusion has no public hostname. Next.js calls it at `http://backend:3001` on the
private API network. Fusion has no wallet or node network access. Ponder and the reader share
Anvil's network namespace for the private queue on 8545. Keep that queue,
raw Anvil on 18567, Ponder SQL and PostgreSQL off public interfaces.
Use the [separate private sockets](INDEXER-RUNTIME.md#private-unix-sockets)
for status and operations. Host probes use the deployment socket for
runtime and health, then check the chain separately inside the fork
namespace. From the frontend's container, API health must return 401 without
the credential. The restricted wallet must report the same chain and checkpoint.

The workflows supply `STAGING_APP_ORIGIN` and `STAGING_WALLET_RPC_ORIGIN`.
Match the [stage role templates](../../deploy/env/stage/) to the
[host bindings](MANUAL-STAGING.md#reachability). Releases upload the base,
stage and ingress Compose files and Caddyfile. Ingress changes take effect
through operator maintenance.

### Service credential

`/run/fusion/stage/service/credential` authorizes Next.js to call Fusion. The host
generates a new random token for every release, restart and boot, and mounts the
directory read-only into those two containers. The file names the environment, the
release and an expiry in seven days. Both services know their own release and read
the file on every request, so Fusion refuses a missing, expired, stale or
wrong-environment credential with 401.

[`fusion-credential.timer`](../../infra/aws/lightsail/host/fusion-credential.timer)
extends the expiry daily, only for the release that `current` points to. A rollback
issues a new token for the restored release. The token never leaves the host and
never appears in an argument, log or artifact. If the application cannot load while
Fusion is healthy, check `systemctl status fusion-credential.service` and Fusion's
`fusion.credential.reject` events.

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
| `compact` | Trim accumulated traces with the existing Anvil image, binary and environment. See [compaction](#reason-compact). |
| `recover` | Anvil stopped or private chain clients detached. See [recovery](#reason-recover). |

For `upstream`, `config`, `version` and `compact`, begin with healthy indexed services.

1. Check the lease, release pointer, existing mounts, settings, binary,
   runtime and origins. Verify 31337, pin, factory code and funded accounts.
   Reserve space for the chain, cache, identity and operations volumes
   and the database plus 20% and 1 GiB.
2. Acquire the lease, stage reviewed files in
   `/opt/base-stock/releases/<sha>-anvil-<run>-<attempt>`, pin the local
   image IDs and verify the Caddy image and configuration.
3. Stop Caddy (30 seconds), then Next.js, Fusion, Ponder and the reader (90 seconds).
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
6. Provision the new binding, start Ponder, publish verified views and start
   the reader. Issue a new credential and start Fusion and Next.js. Verify runtime,
   index generation and checkpoint before opening Caddy. Recheck PostgreSQL
   identity, topology, the credential and HTTPS on both origins. Verification allows up to ten minutes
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

The [stage overlay](../../deploy/compose.stage.yaml) sets `restart: "no"` on every
long-running service. After a reboot the [boot coordinator](AWS-LIGHTSAIL.md#clean-shutdown-and-reboot)
resumes only a verified clean shutdown. A crash or OOM kill leaves the affected
service down until an operator recovers it. That includes Next.js, the API, reader, Ponder,
PostgreSQL and Caddy, which Docker used to restart. Run the
[host setup](../../infra/aws/lightsail/README.md#replacement-host) before deploying
this policy, otherwise a reboot leaves the whole stack down. A normal release refuses
an unhealthy stack. The [restart guard](../../tests/ci/anvil-restart-guard.test.mts)
checks the policy and lifecycle commands. Deployment tests also inspect
rendered commands where shell variables determine the target.

### Boot unit warnings

After every committed release, restart, recovery and installation the coordinator
starts `fusion-runtime.service` and checks that it is enabled and active. If not, the
workflow shows the warning `Boot unit needs an operator` with the state and the
commands to run. The installer prints the same text. The deployment stays committed
and nothing is rolled back.

| State | Meaning | Fix |
| --- | --- | --- |
| `missing` | The unit is not installed. | Run the [host setup](../../infra/aws/lightsail/README.md#replacement-host), then start the unit. |
| `disabled` | Not enabled for the next boot. It is left as the operator set it. | `sudo systemctl enable --now fusion-runtime.service` |
| `masked` | Blocked by an operator. | Unmask it, run the host setup, then start the unit. |
| `inactive` | Enabled, but its start failed or was skipped. | Read `sudo journalctl -u fusion-runtime.service`, fix the cause, then start the unit. |
| `unknown` | The connection or the check failed. | `systemctl status fusion-runtime.service` |

Do not reboot or stop the host until the unit is enabled and active. Without it nothing
stops the fork in order or starts it again. On a host without the setup the
[service credential](#service-credential) is not renewed either and expires after seven days.

### Reason `compact`

A release reports the latest saved state size before starting its batch. At
3 GiB it warns that the next periodic save could exceed the reader's RPC
deadline. This is an advisory threshold based on the local replay. File size
alone cannot predict the duration of the next save. The batch still runs.

The wallet listener and queue live inside the Anvil container. To pick up
changes to that launcher, deploy the application image first, then schedule
the manual `version` workflow. This also loads the reviewed stage settings
and trims existing traces. Future `compact` runs refuse a changed binary or
Anvil environment. If only settings changed, review them and use `config`.

Schedule maintenance between **completed** batches. Check the active journal
and required historical reads first. Restarting loses in-memory historical
state and removes debug traces from transactions already mined. Keep the
verified backup. During the window the workflow closes ingress, captures the
quiet checkpoint and backs up the stopped fork. The launcher streams a compact
copy before loading it. The workflow checks the launcher's transaction count
and before/after sizes, proves chain continuity and rebuilds the index under a
fresh generation before reopening ingress. Zero removed traces with unchanged
size is a successful no-op. Missing or inconsistent evidence stops recovery
before ingress opens. Never edit the live snapshot.

Traces accumulate again after new writes. The 300-second save interval,
32-block history setting and manual-only restart policy remain in place.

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

The browser check can encounter an index still catching up. A temporary API
gateway failure, unavailable configuration or stale load snapshot triggers a
fresh HTTP, desktop and mobile run after 10, 20 and 30 seconds. One complete
run must pass. The gate rejects wrong-chain replies and persistent failures.

Chromium's DevTools can lose the `/api/config` body once the page has read it. The
browser check therefore validates a copy of the response that the application
received. It sends no request of its own and never logs the body. If no copy arrives
within 15 seconds after the page and the response, the check fails with
`STAGING_BROWSER_CONFIG_UNREADABLE`.

## Transaction and rollback evidence

Each run/attempt owns `/opt/base-stock/deployment.active` and a unique
`/opt/base-stock/releases/<full-sha>-<run>-<attempt>` directory. Mutating phases
also take `deployment.lock`. The durable phase file distinguishes preparation,
application replacement, commit and rollback. An active
lease from another run is never overwritten.

Ordinary failures recreate the actual previous reader, Ponder, Fusion and Next.js
images from the private rendered Compose snapshot and issue a credential for the
previous release. This path reruns compatible
migrations and publication. It cannot undo an incompatible database migration,
a generation switch or a fork write. Rollback checks ownership, the current
release pointer and preserved container identities before mutation, and verifies
old image IDs and runtime readiness before marking completion. Keeping a
symlink alone is not considered rollback.

An `always()` recovery step rechecks the durable phase after a failed, cancelled
or interrupted coordinator. A committed transaction is not automatically rolled
back because of a lost final SSH response. Recovery failures remain job failures.
The job leaves a separate budget for recovery and SSH cleanup; forced runner
loss can still require the operator recovery described below.

The uploaded handoff contains only explicitly parsed public/runtime metadata:
commit, image digest, container IDs, selected selectors, mount names, HTTPS
origins, the credential's release name, public contract manifest, generation and
checkpoint. Raw Docker inspect output, complete env files, registry login data,
SSH credentials and rendered Compose documents are never uploaded. The latter
remain mode-`0600` files inside the private host release directory. Child output
and caught exceptions are captured privately and reduced to stable error codes.

The meaningful release regressions run on GitHub: state/identity boundary cases,
failure injection at every coordinator phase, actual host-command generation,
and shell syntax checks without live vendor access. Record SSH and registry
evidence from an actual indexed release separately.

## AWS identity

- Account: `982030430321`
- Region: `ap-northeast-1`
- Instance: the repository variable [`STAGING_LIGHTSAIL_INSTANCE`](#serving-instance)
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

### Serving instance

The repository variable `STAGING_LIGHTSAIL_INSTANCE` names the one Lightsail instance
that both the release and the restart workflow connect to. It has no default. While it
is unset, both workflows stop before requesting AWS credentials and never fall back to
an earlier host. Set it before merging this policy. The current host is
`fusion-staging-tokyo`. Use a repository variable because the AWS jobs have no GitHub
environment.

To switch hosts as part of the [traffic switch](AWS-LIGHTSAIL.md#traffic-switch):

1. Let running release and restart workflows finish and start no new ones. If the
   variable does change between preflight and rollout, the rollout refuses the other
   host's containers.
2. Point the role's inline policy at the new instance ARN, the `target` output in
   Terraform. Without it opening access fails with `AWS_API_FAILED`.
3. Set the variable to the new instance name:
   `gh variable set STAGING_LIGHTSAIL_INSTANCE --body <instance-name>`.
4. Continue with the next master release. Its preflight checks the new host before
   anything changes.

Switching back means repeating steps 1 to 3 with the earlier name and ARN. No workflow
file changes in either direction.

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
captures the preflight handoff. The second session carries the coordinated rollout. Each session closes its own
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

# Lightsail staging deployment access

This runbook describes the staging coordinator and transport implemented in
`deploy-lightsail.yml`, `staging-release.mts` and `lightsail-access.mts`. All jobs
use GitHub-hosted Ubuntu 24.04 and Node 22. As of the implementation review on
21 December 2026, the AWS release is still the manually deployed `d1adc1a`;
the new workflow's first successful master rollout remains to be demonstrated.
Container builds, validation, frontend prebuilds and browser checks execute on
GitHub. The host pulls an immutable image and replaces its application services.

## Coordinated release sequence

The reusable staging workflow runs only after the master push's release gate.
It has one non-cancelling concurrency group for the entire vendor handover.

1. Download the current attempt's validated `release-image-<attempt>` artifact, verify its OCI commit
   label, and publish it to GHCR. Every subsequent host command selects the
   immutable `ghcr.io/investifi/base-stock-maxxing@sha256:...` digest.
2. Open a short SSH session for read-only preflight. Capture the running Compose
   project, application images, Anvil and Caddy identities, binary hash, named
   volumes, runtime generation, fork pin and canonical chain checkpoint. Read
   only selected non-secret settings from the existing frontend/gateway/compose
   env files and require them to match the workflow's fixed origins. Check both
   HTTPS ingress paths and close SSH before the frontend build.
3. Build and upload a Vercel Preview-target staging candidate on GitHub using
   those exact service and wallet origins. Its source SHA and Fusion environment
   metadata must match the release. This job does not move the stable alias.
4. Open the rollout SSH session and recheck that preflight state is unchanged.
   Acquire the host transaction lease. Save the previous fully rendered Compose
   configuration and gateway env privately on the host; pin the actual previous
   Docker image IDs for rollback. Pull the new digest with the job's short-lived
   registry credential, verify its OCI SHA, and remove the registry credential.
5. Stop the old backend and gateway gracefully, authorize exactly the previous
   and candidate Vercel deployment IDs, then recreate only backend and gateway.
   Compose uses `--no-deps --no-build --pull never`. Verify the new image IDs,
   strict staging selectors, preserved runtime and reachable ingress.
6. Run candidate HTTP/config/read-RPC checks, move `fusion-stg.vercel.app` to the
   candidate, and run genuine desktop/mobile browser checks at the stable origin.
7. Restrict the gateway allowlist to the candidate, recreate only gateway, and
   repeat the exact-alias HTTP/browser checks. Only then update the host release
   pointer and mark the transaction committed.
8. In a separate workflow step, append this commit's
   [demo batch](#demo-batch-per-release) if contracts or demo code changed. A failed batch turns the workflow red
   and never rolls back the release.

The gateway requires Vercel's Preview OIDC identity for staging. This pipeline
never uses `--prod`, Vercel Production promotion, wildcard deployment IDs, or
browser-Origin spoofing. The two application profiles remain distinguished by
Fusion metadata and runtime bindings.

## Persistent runtime and configuration

The project is always `fusion-lightsail`, with existing volumes
`fusion-lightsail_chain`, `fusion-lightsail_catalog`, `fusion-lightsail_cache` and
`fusion-lightsail_caddy_data` declared external in the release override. A missing or remapped volume is an
error. No release invokes fresh bootstrap, initial funding, fork reset, `compose
down`, image build, or volume deletion on the instance. After commit, a release
appends its demo batch (below) through the one-shot bootstrap job.

### Demo batch per release

After the release is committed, the next workflow step runs
`staging-release.mts populate`. It first decides whether a batch is needed. It
finds the newest completed batch journal whose end block is still on this fork,
and lists the files that changed between that commit and this one.
[`batch-selection.mts`](../../scripts/deploy/batch-selection.mts) counts
`contracts/`, `scripts/contracts/`, `scripts/demo/` and the few data files that
decide what a batch mints, including the approved Clanker launches. Backend, UI
and shared code alone don't count. The comparison starts from the last completed
batch rather than the previous release, so a skipped or failed batch never hides
a change that still needs one. If no completed batch is found, or the commits
can't be compared, the batch runs. The step logs `running` or `skipped` with the
reason, and a skipped batch passes.

When a batch is needed, the step takes the host lease again, rechecks the preserved Anvil and Caddy
containers, and runs `bootstrap.cjs --batch <sha>` from the candidate image in
Anvil's network namespace (`--profile jobs run --rm --no-deps`, at most 45
minutes). The job verifies the existing deployment, tops up the public demo
wallets to their initial USDC and gas allocation, then appends 96 originals
and 36 curated portfolios named `D<sha4><serial>` / `… · r<sha7>`. It reads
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

Anvil keeps its existing container, image ID and mounted binary. The Caddy
container keeps its existing ID, process start time and shared Anvil network
namespace. These checks prevent an incidental Anvil upgrade or checkpoint-format
change. The safe handoff and host ledger explicitly retain the preserved Anvil
image reference, image ID and binary SHA-256, independently of the new backend
image. Backend and gateway may be recreated; a restarted Anvil/Caddy or changed
fork generation causes failure. New blocks are allowed only when the previous
checkpoint remains canonical.

`ENV=STAGING` is the operator selector. All Compose commands explicitly select
it and derive the internal compatibility binding `APP_ENV=stage`. A historical
manual container may have only `APP_ENV=stage`; preflight and rollback accept
that exact legacy case, while rejecting DEV/PROD or conflicting selectors. The
new backend and gateway must expose both `ENV=STAGING` and `APP_ENV=stage`.

### Fixed HTTPS ingress

Caddy (`deploy/compose.ingress.yaml`, `deploy/Caddyfile`) terminates TLS on the
instance with Let's Encrypt certificates kept in `fusion-lightsail_caddy_data`.
It shares the Anvil network namespace, so the anvil service publishes the only
host ports, TCP 80 and 443; the gateway listeners stay on loopback.

| Origin | Caddy upstream | Gateway |
| --- | --- | --- |
| `https://api-stg.jitterlabs.xyz` | `127.0.0.1:8080` | service gateway, Vercel OIDC |
| `https://rpc-stg.jitterlabs.xyz` | `127.0.0.1:8546` | wallet gateway, restricted RPC methods |

The wallet gateway sends CORS headers for one browser origin,
`https://explorer.ethui.dev`, so the ethui explorer can read the staging chain.
The method allowlist and rate limits still apply. Wallet extensions do not depend
on these headers, and the service gateway sends none.

The fixed origins are configured once, as `STAGING_BACKEND_ORIGIN` and
`STAGING_WALLET_RPC_ORIGIN` in `deploy-lightsail.yml`. Preflight requires the
host's `frontend.env` (`BACKEND_URL`, `WALLET_RPC_URL`) and `compose.env`
(`STAGING_API_HOST`, `STAGING_RPC_HOST`, the hostnames Caddy serves) to match
them, verifies that the wallet origin serves the local fork's checkpoint, and
passes the validated origins to the frontend build. A mismatch stops the release
before any mutation; the workflow never rewrites ingress settings.

Preflight rejects any other running container in the project, including a
leftover Quick Tunnel connector, any published port other than Anvil's 80/443,
and a Caddy image other than the reviewed digest (`INGRESS_IMAGE` in
`staging-policy.mts`, checked against the Compose file in CI). Every release
renders the same Compose files, including `compose.ingress.yaml`, and uploads
the commit's `Caddyfile`, but only backend and gateway are recreated. A changed
Caddyfile or Caddy image therefore takes effect only through the
[manual Anvil restart](#manual-anvil-restart), never during an application release.
Releases and restarts render one shared file set (`deployComposeFiles` and
`DEPLOY_SOURCES` in `staging-host.mts`), so Anvil's and Caddy's Compose
configuration hash does not change between them. The move from Quick Tunnels to
this ingress is a one-time
[operator cutover](MANUAL-STAGING.md#cutover-to-the-fixed-origins).

### Staging catalog start block

Staging's backend sets `CATALOG_INDEX_FROM_BLOCK=66837943` in
[`compose.stage.yaml`](../../deploy/compose.stage.yaml); production leaves
it unset and indexes the full history. Anvil keeps every upstream block and
receipt it serves in memory, so backfilling history toward the earliest Clanker
deployment through Anvil ran it out of memory on 23 December 2026. The staging
catalog already covers block 66,837,943 through the pin (73,277,761), so with this
bound it reports complete and the worker sends no historical requests. Staging
lists only tokens launched in that range. The value is not a secret, so it is versioned in
the Compose file and every release deploys it; the host's `backend.env` does not
set it. The backend's env file still never holds the archive URL. A pin below the bound stops the backend with
`INDEX_START_ABOVE_PIN CATALOG_INDEX_FROM_BLOCK` (see
[index start block](CLANKER-INDEX.md#index-start-block)).

Only one backend writes the catalog at a time. The single-host replacement has
a bounded service interruption while the backend and gateway restart. Catalog
and cache contents stay on their existing volumes; application rollback does
not rewind SQLite files or chain state. Schema-changing releases require an
explicit compatible migration/rollback design before entering this path.

## Manual Anvil restart

`staging-anvil.yml` is the only path that restarts Anvil or Caddy, and the only
writer of the host's `anvil.env`. It runs by manual dispatch from `master` only,
with a required reason, and shares the `fusion-staging-release` concurrency
group with releases, so a release and a restart never overlap. It uses the same
role, OIDC subject (no GitHub `environment:`), SSH transport and fixed origins as
releases. Only the restart step receives `STAGING_BASE_FORK_UPSTREAM_RPC_URL`.
`staging-anvil.mts` performs host I/O, and `staging-anvil-policy.mts` holds its
decisions. Reason `recover` adds `staging-anvil-recover.mts` (host I/O) and
`staging-anvil-recover-policy.mts` (decisions); see [Reason `recover`](#reason-recover).

| Reason | Accepted when | Anvil image |
| --- | --- | --- |
| `upstream` | The rendered `anvil.env` differs from the host's, and the Anvil binary is unchanged. | The running one. |
| `config` | The Anvil binary is unchanged. Use it for Compose, Caddyfile or Caddy image changes. | The running one. |
| `version` | The current application image or `/opt/base-stock/bin/anvil` differs from what Anvil runs. Install a new binary on the host first. | The current backend image. |
| `recover` | Anvil is stopped, or Anvil is healthy but the backend, gateway or Caddy is outside its current network namespace. | The stopped one; Anvil is not touched when it is healthy. |

The first three reasons require a healthy Anvil and backend.

The sequence runs as follows:

1. Read-only checks: no active lease, existing volumes and env files, the current
   release pointer, host and running Anvil binary hashes. The topology must have
   exactly one healthy Anvil and backend and one gateway. Before cutover it may
   still contain Quick Tunnel connectors on the retired `cloudflared` image; any
   other running container is refused. The host `frontend.env`/`compose.env`
   must already name the configured origins. The backend runtime proof and the
   Anvil probe (chain 31337, pin block hash, factory code, funded test accounts)
   must pass, and the free disk space must cover the backup with a margin.
2. Prepare: take the `deployment.active` lease (releases then stop at
   preflight). Create `/opt/base-stock/releases/<sha>-anvil-<run>-<attempt>`,
   upload the commit's Compose files and `Caddyfile`, and add a
   `release.override.json` that pins the local image IDs and the external
   volumes. Create `fusion-lightsail_caddy_data` if it is missing, pull the
   digest-pinned Caddy image and validate the configuration.
3. Quiesce: stop Caddy and any tunnel connector (30 s), then the gateway and
   the backend (90 s). Probe Anvil again while nothing can write to it.
4. Stop Anvil with a 120 s grace period, so it writes its state file. Only exit
   code 0 or 143 without an OOM kill counts as a graceful stop.
5. Back up `/demo/chain` (state file and mnemonic), the whole fork cache volume
   and the previous `anvil.env` to `/opt/base-stock/backups/anvil-<run>-<attempt>/`
   (mode 0700, with `SHA256SUMS`).
6. Render `anvil.env` from the committed stage example and install it from SSH
   stdin with mode 0600. Its hash is checked on the host.
7. Remove the stopped old containers, including tunnel connectors. Recreate
   Anvil alone and require the same pin, the same factory code, the previous
   head still canonical and not ahead of the new head, and identical balances
   for all 20 test accounts. Then start the backend, the gateway and Caddy, in
   that order.
8. Verify for up to 10 minutes, to allow for certificate issuance: the full
   release topology (`verifyTopology`), host bindings, an unchanged runtime
   generation and pin, a canonical checkpoint, and HTTPS on both hostnames.
9. Commit: `current` points to the restart directory, `previous` to the old
   release, and the lease is released.

A failure before new containers exist (phases `stopping` to `configured`)
restores the previous `anvil.env` if it was replaced, starts the stopped
originals in reverse stop order and releases the lease. The job still fails. A
failure after that point marks the phase `failed` and keeps the lease, which
blocks releases. Then an operator inspects the runtime, restores from the backup
directory if needed, and removes `deployment.active`. Cancelling the job also
leaves the lease. Backups are not pruned automatically. A backup holds the
previous `anvil.env`, and a release's rendered `*.compose.json` files include
the `anvil.env` contents. Both contain an upstream key, so these directories
stay mode 0700 and are never uploaded.

### No automatic Anvil restart

Anvil never restarts automatically. `deploy/compose.stage.yaml` gives the anvil
service `restart: "no"`; the backend, gateway and Caddy keep `unless-stopped`.
After a crash, an OOM kill or a host reboot, Anvil stays stopped with its exit
evidence (exit code, `OOMKilled` flag, finish time and logs) until an operator
runs `staging-anvil.yml`. Staging is unavailable until then, because the backend,
gateway and Caddy share Anvil's network namespace. The workflow's preflight
still requires a running, healthy Anvil, so a stopped one needs the
[`recover`](#reason-recover) reason. A release that finds the stack unhealthy
refuses with `STAGING_CONTAINERS_UNHEALTHY` and a workflow error that names
this workflow and the `recover` reason; the release changes nothing.

These host settings were applied on 23 December 2026, without restarting
Anvil. The running Anvil container's policy was set to `no`
(`docker update --restart=no`). Docker `live-restore` is on, so a daemon
restart leaves containers running. The `docker.io` package is held, so a
package upgrade cannot restart the daemon.

`tests/ci/anvil-restart-guard.test.mts` fails if the rendered staging Compose
configuration, with or without a release or restart override, gives Anvil any
other policy. It also fails if a workflow, a `scripts/deploy` script or the
Lightsail Terraform contains a command that stops, starts, restarts, recreates,
removes or `up`s Anvil. The manual restart path (`staging-anvil.yml`,
`staging-anvil.mts`, `staging-anvil-policy.mts`) is exempt. The test also
catches a Compose command that names no service, and an `up` or `run` without
`--no-deps`, which would start Anvil as a dependency. It also catches a stop of
the Docker daemon or a reboot of the host or instance. The check is lexical, so
it cannot resolve a target held in a variable. For those commands, the release
and populate integration tests check the generated commands.

### Reason `recover`

Anvil's restart policy is `no`, so nothing starts it again after an OOM kill, a
crash or a host reboot. The backend, gateway and Caddy join Anvil's network
namespace (`network_mode: service:anvil`, stored as `container:<anvil id>`). If
Anvil's process restarts in the same container, they still show that mode but
keep the old namespace, and both hostnames stop serving. Use `recover` for these
two states, and only for them:

1. **Anvil stopped.** The first steps after the container list are read-only.
   They record into the run evidence (`restart.log`) the exit code, `OOMKilled`,
   `StartedAt`, `FinishedAt`, the restart count, the container state error and
   the last 200 log lines. The host replaces URLs in the log lines before
   sending them. The runner then redacts the archive URL and key in any
   encoding, any other URL and any key-shaped token. This record stays even if
   a later check refuses the run. The binary that a stopped container ran
   cannot be read anymore, because `/usr/local/bin/anvil` is a bind mount of
   `/opt/base-stock/bin/anvil`, resolved again when the container starts. So the
   container's mount must still point at that path, and the file's change time
   (`stat -c %Z`) must not be later than the container's last start. Otherwise
   the run stops with `UNREVIEWED_ANVIL_VERSION_CHANGE`. The installed binary's
   hash is reported in the plan. Then the restart sequence above runs, with
   these differences. The ingress and applications are stopped if they still
   run. Anvil is not stopped again, only confirmed stopped. There is no quiet
   pre-restart probe. Anvil is recreated alone (its healthcheck checks the
   pinned block). The backend and gateway start next, and the runtime proof
   then supplies the pin, factory and settlement token. The Anvil probe must
   pass `chainReady` before Caddy starts. Verification compares later reads
   against that first probe. Blocks mined after Anvil's last state save
   (`ANVIL_STATE_INTERVAL_SECONDS`) are lost in a crash, and nothing can
   detect it. If the run fails before new containers exist, the previous
   `anvil.env` is restored, the stopped originals stay stopped and the lease is
   released.
2. **Dependents detached.** Anvil must be running and healthy, with the fixed
   ingress topology. The backend and gateway must come from the current
   release's Compose files. For each container's main process, the host reads
   the inode of `/proc/<pid>/ns/net`. A dependent whose inode differs from
   Anvil's, or that has no process, is detached. The run takes the lease, then
   recreates only the backend (waiting for health), the gateway and Caddy, each
   with `up -d --no-deps --no-build --pull never --force-recreate`. It uses
   `deploy/` of the release that `current` points to. Anvil is never stopped,
   started or recreated. Every mutating step first checks that Anvil's
   container ID, `StartedAt` and restart count are unchanged, and checks it
   again after the last `up`. Verification requires the release topology, the
   same container images, new dependent containers in Anvil's namespace, the
   runtime proof including backend health, and HTTPS on both hostnames. If
   Anvil changed, the run fails with `ANVIL_CHANGED_DURING_RECOVERY`. The
   commit releases the lease and leaves `current` and `previous` unchanged. The
   run directory records the phase and `reason`. A failure after the first
   `up` marks the phase `failed` and keeps the lease.

`recover` refuses everything else before taking the lease:
`RECOVER_NOT_NEEDED` when every dependent is in Anvil's namespace,
`RECOVER_ANVIL_UNHEALTHY` when Anvil runs but is not healthy, and the topology
codes above for unexpected containers or mounts. For a configuration, upstream
or version change, use the matching reason once the runtime is healthy again.

## Transaction and rollback evidence

Each run/attempt owns `/opt/base-stock/deployment.active` and a unique
`/opt/base-stock/releases/<full-sha>-<run>-<attempt>` directory. Mutating phases
also take `deployment.lock`. The durable phase file distinguishes preparation,
application replacement, gateway finalization, commit and rollback. An active
lease from another run is never overwritten.

Ordinary failures restore the previous frontend alias, then recreate the actual
previous backend and gateway images from the private rendered Compose snapshot
and restore the exact previous allowlist. Rollback checks ownership, the current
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
vendor access. Passing these tests does not substitute for the first real master
deployment and its Vercel/SSH/registry evidence.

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

# AWS Lightsail infrastructure boundary

## Reference and adaptation

The reference is Jitter Labs' [spread-capture/trader-iac](https://github.com/spread-capture/trader-iac/tree/016722cebe89a82264054620ac8fbf84e52bc4c0),
reviewed at commit `016722cebe89a82264054620ac8fbf84e52bc4c0`.
Its `versions.tf`, `instance.tf`, `network.tf`, `management-address.tf`,
`main.tf`, and `backend.hcl.example` were inspected.

That root adopts an existing `c8a.large` EC2 instance in Tokyo. It has fixed
account/resource identities, separate management/native network interfaces,
Terraform deletion protection, and a persistent management Elastic IP. Its
backend example says the authoritative state belongs to an HCP Terraform
workspace and that its old S3 backend is retired.

Fusion adapts the separation of instance, networking, provider configuration and
outputs; the allowed-account guard; deletion protection; and stable addressing.
It does not copy the live account IDs, imports, network interfaces, IAM profiles,
KMS keys, machine tuning, or Terraform state. The resulting resources are
Lightsail resources, not EC2 resources with a different instance type.

## Ownership

[infra/aws/lightsail](../../infra/aws/lightsail/README.md) owns cloud resource
configuration. `docker/` owns the existing container build and demo scenarios.
[Deployment files](../../deploy/) define the indexed Compose services, private
networks and role settings. The [operator runbook](MANUAL-STAGING.md)
covers host prerequisites and the [first switch](INDEXER-CUTOVER.md)
requires a separate manual dispatch.

The Terraform root defines:

- One Ubuntu Lightsail instance using the 2 vCPU / 4 GB bundle, with an explicit
  account, region, availability zone, environment, and existing SSH key pair.
- A persistent public IPv4 address.
- A public firewall allowing HTTP/HTTPS and SSH from explicitly supplied /32s.
  Only Caddy publishes the application ports. Keep the API, wallet listener,
  Anvil, Ponder and PostgreSQL private behind their respective network boundaries.
- A dedicated S3 state backend with locking, configured at initialization.
  Its bucket is separately owned and must already exist.

HTTP/HTTPS firewall rules do not provide TLS or a reverse proxy. Host setup,
authenticated ingress, application secrets, image delivery, backups, and restore
validation remain separate deployment responsibilities. The base Terraform root
contains no secrets, application bootstrap, or provisioning commands.

The instance's root disk will contain runtime data unless deployment configures
separate storage. Keep PostgreSQL 16 on a persistent volume and monitor disk,
memory, CPU and database connections alongside Anvil. Verify matching chain
and database recovery, including application data and journals, before
cutover. Deletion protection alone cannot recover a checkpoint.

## Validation and release boundaries

`.github/workflows/terraform.yml` runs formatting, initialization without a remote
backend, schema validation and mocked plan tests when selected by
`Validate`, including every master push. It needs no AWS credentials and
never applies. Application CD and its provisioning/runtime prerequisites are
documented in [CI and Lightsail release boundary](CI-CD.md); Terraform validation
never provisions or deploys the application.

A real plan still requires AWS credentials, chosen deployment inputs, a configured
state bucket, and confirmation that the bundle and blueprint are available in
the selected region. Infrastructure provisioning alone is not a completed AWS
migration and does not authorize GCP teardown.

## Proposed migration to compute-optimized Lightsail

The staging target is the **$42/month Linux compute-optimized bundle** in
Tokyo (`ap-northeast-1`), with public IPv4, 2 dedicated vCPUs, 4 GB RAM,
160 GB SSD and 5 TB transfer. The current `medium_3_0` costs $24/month
with 2 burstable vCPUs, 4 GB RAM and 80 GB SSD. The steady-state increase
is $18/month, excluding temporary host overlap and backups. See [AWS pricing](https://aws.amazon.com/lightsail/pricing/)
and [dedicated CPU performance](https://aws.amazon.com/about-aws/whats-new/2026/04/lightsail-compute-optimized-instances/).
The goal is sustained CPU capacity for the indexed runtime. Application
throughput and memory headroom still need measurement on a populated fork.
See the [customer demo handoff](../maintenance/CUSTOMER-DEMO.md) for staging
frontend ownership, reproducible population and customer access.

### Terraform and cutover boundaries

Both bundles pass the current CPU and RAM check. Reconfirm the active Linux
IPv4 compute-optimized bundle `c_large_1_0` with `aws lightsail get-bundles --region ap-northeast-1`
before implementation. Pin that ID in Terraform and assert it in the
[mocked plan](../../infra/aws/lightsail/tests/instance.tftest.hcl). Verify
the Ubuntu 24.04 blueprint and compatibility with the pinned images and Anvil
binary in the target zone.

Lightsail [changes plans by creating a new instance](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-right-size-instance.html).
Provision a separately named host alongside `fusion-staging-tokyo` with its
own Terraform resource and restricted firewall. Keep deletion protection on
the source and the existing [static IP](../../infra/aws/lightsail/network.tf).
The initial plan must leave the IP attachment and source untouched.

### Fresh staging installation

Build a Fusion-only host with empty volumes and a new release identity.
Carry over no database, fork files, credentials, journals, application data
or other workloads. Retain the verified staging Base block and hash. Record the pin, release SHA,
image digests and seed inputs so a second isolated installation can be
compared against the first. The [demo acceptance checks](../maintenance/CUSTOMER-DEMO.md)
must demonstrate reproducibility before the address moves.

The existing [indexed cutover](INDEXER-CUTOVER.md) expects previous state.
A new host needs a separate explicit initialization path under the deployment
lease. Validate empty volumes, initialize PostgreSQL roles and migrations,
start the pinned fork privately, bootstrap contracts and funding, then provision
the binding and index generation. Start reader and Ponder, publish verified views,
then start the API and Next.js. Populate only after the staging frontend can
serve configuration and simulations through the approved origin. A partial
installation requires explicit reconciliation. Never infer a new installation
from missing state.

### Traffic switch

Rehearse the new stack in isolation. Suspend releases, restarts and seed
writers on both hosts during handoff. Keep public writes blocked. Move only
the existing static IP attachment after local checks pass. Coordinate the
Terraform outputs, tagged instance ARN in the [deploy policy](../../infra/aws/lightsail/github-deploy/policy.json),
verified SSH host key and target in both [release](../../.github/workflows/deploy-lightsail.yml)
and [restart](../../.github/workflows/staging-anvil.yml) workflows. Keep master
trust and avoid firewall changes while temporary SSH access is leased.

Verify frontend and wallet DNS, Caddy TLS and application readiness. Complete
the controlled population and wallet checks before admitting customers. Leave
traffic blocked on failure. Retire the old host separately after acceptance.
[Stopped instances](https://aws.amazon.com/lightsail/faq/) still incur charges.

## Proposed host provisioning and startup

The [manual restart policy](LIGHTSAIL-DEPLOYMENT.md#no-automatic-anvil-restart)
still applies today. The [stage overlay](../../deploy/compose.stage.yaml) disables
Anvil restarts while the other five services use `unless-stopped`. Docker can
therefore attempt to restart clients before their fork exists.

### First boot and release ownership

| Owner | Responsibility |
| --- | --- |
| Terraform | Supply a reviewed, secret-free launch script through Lightsail user data when creating the target. Preserve deletion protection and static IP ownership. |
| Cloud-init | Install Docker Engine and Compose, configure log rotation, create the host accounts and persistent directories, and install the boot unit and volatile directory rules. Record the installed configuration version only after verification. |
| Deployment operator | Supply fresh role credentials, the verified Anvil binary and authorized release metadata through a private handoff. Initiate the first installation explicitly. |
| systemd | Run one startup and shutdown coordinator after mounted storage, networking and Docker are available. Report readiness or a specific failure to the journal without printing secrets. |
| Docker Compose | Own the containers, networks and volumes. The coordinator selects services from the installed release. Regular releases keep the existing manual Anvil restart boundary. |

The [instance resource](../../infra/aws/lightsail/instance.tf) ignores changes to
`user_data`. An existing host receives the same idempotent setup through a
separate operator invocation. Editing launch data must never force replacement
or trigger a deployment. Repeating setup preserves credentials, volumes and
the active release. A freshly provisioned host with no release waits offline
for explicit initialization.

### Clean shutdown and reboot

Only a verified clean shutdown qualifies for unattended resume. Startup and
shutdown take the [deployment lease](LIGHTSAIL-DEPLOYMENT.md) and stop on an
active or interrupted transaction. Neither may clear another writer's lease.
The coordinator owns boot ordering. Services behind its checks must have
Docker autostart disabled before unattended resume is enabled.

**Shutdown.** Block public API and wallet requests, drain writes and quiesce
Next.js, the backend, reader and Ponder. Capture the quiet fork checkpoint, flush and
stop Anvil, then stop PostgreSQL cleanly. Only after successful completion
write a root-owned, single-use clean shutdown record on persistent storage.
Bind it to the release, image and binary digests, volume identities, fork pin,
generation, canonical head, factory code and funding evidence. An interrupted
shutdown leaves no valid record.

**Reboot.** The following gates run in order.

1. Resolve `/opt/base-stock/current` and verify the installed images, binary,
   settings, existing volumes and shutdown record. Consume the record atomically
   before starting the runtime so an interrupted boot cannot reuse it.
2. Recreate the [volatile directories](INDEXER-CUTOVER.md#prepare-the-offline-handoff)
   under `/run/fusion/stage` with their documented owners and modes. Restore the
   reviewed service identity from protected configuration. Never replay
   approval evidence or restore a stale socket.
3. Start PostgreSQL and verify the expected database. Caddy may start early only
   with a maintenance configuration that returns 503 for public application and
   wallet requests. Otherwise keep it stopped until the final gate.
4. Start the existing Anvil service privately. Verify chain 31337, fork pin,
   canonical checkpoint, factory and test balances against the shutdown evidence.
   Keep port 8545 private. A missing state file must never create a fresh fork.
5. Follow the [verified restart sequence](../../scripts/deploy/staging-anvil.mts).
   Provision the new index generation for the resumed node, recreate reader and
   Ponder in its network namespace, publish the verified index and start the API.
   Confirm the runtime manifest, fork continuity and indexed checkpoint locally.
   Start the installed Next.js image and verify its configuration against that API.
6. Enable Caddy forwarding only after those checks pass. Verify the authenticated
   frontend-to-API path and restricted wallet origin before reporting ready. Close forwarding
   again if either check fails.

A missing or stale record, crash, OOM, failed check or timeout leaves traffic
blocked and requires [operator recovery](LIGHTSAIL-DEPLOYMENT.md#reason-recover).
Boot never fetches a newer release, runs schema migrations, deploys contracts,
reseeds the demo or resets the fork.

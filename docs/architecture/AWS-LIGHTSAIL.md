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

## Proposed host provisioning and startup

This design keeps the existing instance, bundle, storage, static IP and firewall.
It describes future startup behavior. The [manual restart policy](LIGHTSAIL-DEPLOYMENT.md#no-automatic-anvil-restart)
still applies today. The [stage overlay](../../deploy/compose.stage.yaml) disables
Anvil restarts while the other five services use `unless-stopped`. Docker can
therefore attempt to restart clients before their fork exists.

### First boot and release ownership

| Owner | Responsibility |
| --- | --- |
| Terraform | Supply a reviewed, secret-free launch script through Lightsail user data when creating a host. Keep deletion protection and the existing resource identities. |
| Cloud-init | Install Docker Engine and Compose, configure log rotation, create the host accounts and persistent directories, and install the boot unit and volatile directory rules. Record the installed configuration version only after verification. |
| Deployment operator | Supply role credentials, the verified Anvil binary, authorized release metadata and persistent state through the existing private handoff. The first indexed cutover remains explicit. |
| systemd | Run one startup and shutdown coordinator after mounted storage, networking and Docker are available. Report readiness or a specific failure to the journal without printing secrets. |
| Docker Compose | Own the containers, networks and volumes. The coordinator selects services from the installed release. Regular releases keep the existing manual Anvil restart boundary. |

The [instance resource](../../infra/aws/lightsail/instance.tf) ignores changes to
`user_data`. An existing host receives the same idempotent setup through a
separate operator invocation. Editing launch data must never force replacement
or trigger a deployment. Repeating setup preserves credentials, volumes and
the active release. A freshly provisioned host with no release waits offline
for the [first cutover](INDEXER-CUTOVER.md).

### Clean shutdown and reboot

Only a verified clean shutdown qualifies for unattended resume. Startup and
shutdown take the [deployment lease](LIGHTSAIL-DEPLOYMENT.md) and stop on an
active or interrupted transaction. Neither may clear another writer's lease.
The coordinator owns boot ordering. Services behind its checks must have
Docker autostart disabled before unattended resume is enabled.

**Shutdown.** Block public API and wallet requests, drain writes and quiesce
the backend, reader and Ponder. Capture the quiet fork checkpoint, flush and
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
   deployment allowlist from verified release authorization. Never replay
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
6. Enable Caddy forwarding only after those checks pass. Verify the authenticated
   API and restricted wallet origins before reporting ready. Close forwarding
   again if either check fails.

A missing or stale record, crash, OOM, failed check or timeout leaves traffic
blocked and requires [operator recovery](LIGHTSAIL-DEPLOYMENT.md#reason-recover).
Boot never fetches a newer release, runs schema migrations, deploys contracts,
reseeds the demo or resets the fork.

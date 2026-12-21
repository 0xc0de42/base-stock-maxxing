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
The separate split-runtime branch's `deploy/` directory owns application Compose
and environment configuration; it must be integrated before that runtime can be
deployed from this branch.

The Terraform root defines:

- One Ubuntu Lightsail instance using the 2 vCPU / 4 GB bundle, with an explicit
  account, region, availability zone, environment, and existing SSH key pair.
- A persistent public IPv4 address.
- A public firewall allowing HTTP/HTTPS and SSH from explicitly supplied /32s.
  Backend, gateway and Anvil ports are not opened directly.
- A dedicated S3 state backend with locking, configured at initialization.
  Its bucket is separately owned and must already exist.

HTTP/HTTPS firewall rules do not provide TLS or a reverse proxy. Host setup,
authenticated ingress, application secrets, image delivery, backups, and restore
validation remain separate deployment responsibilities. The base Terraform root
contains no secrets, application bootstrap, or provisioning commands.

The instance's root disk will contain runtime data unless deployment configures
separate storage. Deletion protection is not data durability: a working backup
and restore procedure is required before migrating the chain and catalog.

## Validation and release boundaries

`.github/workflows/terraform.yml` runs formatting, initialization without a remote
backend, schema validation, and mocked plan tests on feature/fix/refactor/master
pushes and PRs targeting master. It needs no AWS credentials and never applies.
The application release workflow also calls these checks before its Lightsail
deployment job. Application CD and its provisioning/runtime prerequisites are
documented in [CI and Lightsail release boundary](CI-CD.md); Terraform validation
never provisions or deploys the application.

A real plan still requires AWS credentials, chosen deployment inputs, a configured
state bucket, and confirmation that the bundle and blueprint are available in
the selected region. Infrastructure provisioning alone is not a completed AWS
migration and does not authorize GCP teardown.

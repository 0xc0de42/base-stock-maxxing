# Fusion Lightsail infrastructure

Terraform owns the adopted Lightsail host, its static IPv4 address and public
firewall, and an [optional replacement host](#replacement-host). It does not deploy
containers, restore chain state, configure TLS/DNS, or remove GCP resources. See the [architecture and source notes](../../../docs/architecture/AWS-LIGHTSAIL.md).

## Validate without AWS credentials

Use Terraform 1.10 or newer (CI uses 1.10.5):

```sh
terraform -chdir=infra/aws/lightsail fmt -check -recursive
terraform -chdir=infra/aws/lightsail init -backend=false -input=false -lockfile=readonly
terraform -chdir=infra/aws/lightsail validate
terraform -chdir=infra/aws/lightsail test
```

Tests use a mocked AWS provider. They do not prove regional bundle or blueprint
availability, account permissions, or live instance capacity.

## Prepare a real plan

Copy `terraform.tfvars.example` to `terraform.tfvars` and `backend.hcl.example`
to `backend.hcl` in this directory. Replace all placeholders. The region in the
backend file is the state bucket region; the variable selects the instance region.
Use an existing Lightsail SSH key pair and operator IPv4 /32 addresses.

The state bucket must already exist with versioning, encryption and public access
blocking. Use a dedicated state key per environment and grant the operator access
to both the state object and its S3 lockfile. Do not reuse Jitter Labs' state,
workspace, credentials, or resources. Keep real inputs, plans and state out of Git.

Authenticate using the AWS credential chain, then confirm available bundles and
blueprints with `aws lightsail get-bundles` and `aws lightsail get-blueprints` in
the chosen region. The intended bundle is `medium_3_0` (2 vCPUs / 4 GB) and the
blueprint is `ubuntu_24_04`; confirm the image architecture supports the pinned
Linux amd64 Anvil binary before deployment.

```sh
terraform -chdir=infra/aws/lightsail init -reconfigure -backend-config=backend.hcl
terraform -chdir=infra/aws/lightsail plan -out=review.tfplan
```

Review account, region, cost and resource changes before applying the saved plan.
Do not run infrastructure apply as part of routine application releases. If a
Fusion instance already exists, import it into this dedicated state before planning
instead of creating a duplicate. No existing instance is assumed by this root.

`prevent_destroy` blocks Terraform instance replacement and static-IP deletion
while these resource definitions remain present. It is not a backup and does not
prevent deletion through AWS or removal of the resource configuration.

## Replacement host

Two variables control the compute-optimized Tokyo host. Their defaults plan no
change to the adopted source, its static IP or the attachment.

| Variable | Default | Effect |
| --- | --- | --- |
| `target_instance_name` | `null` | Creates a second `c_large_1_0` instance with this name, deletion protection and a firewall that admits only restricted SSH. |
| `static_ip_host` | `"source"` | `"target"` moves the existing static IP to the new host and opens its ports 80 and 443. The source stays until it is retired separately. |

Confirm `c_large_1_0` with `aws lightsail get-bundles --region ap-northeast-1` before
planning. The `target` output carries the instance ARN for the deploy policy. The
`backend` output follows the static IP.

The target's launch data unpacks the files in [`host/`](host/) and runs `setup.sh`,
which writes `/var/log/fusion-host-setup.log`. The script contains no secrets. It
installs Docker Engine and Compose with log rotation, reserves the numeric container
accounts, creates `/opt/base-stock` and enables `fusion-runtime.service` without
starting it. It also starts `fusion-credential.timer`, which stays idle until a release
exists and then renews the
[service credential](../../../docs/architecture/LIGHTSAIL-DEPLOYMENT.md#service-credential) daily.
`/opt/base-stock/host-setup.json` appears only after every check passed. Install staging
with the [fresh installation](../../../docs/architecture/LIGHTSAIL-DEPLOYMENT.md#fresh-installation).

Terraform ignores later launch data changes. To apply an edited setup to a running
host, copy the `host/` directory there and run `sudo bash setup.sh`. Repeating it keeps
credentials, volumes, containers and the active release. It refuses to run during a
deployment and never replaces an existing Docker configuration. On a host that has
Docker without the committed `daemon.json`, install that file and restart Docker in a
maintenance window first.

## Staging adoption

The live staging host (`fusion-staging-tokyo`, account 982030430321, ap-northeast-1)
was provisioned before this root and is adopted under its existing names through
`instance_name` and `static_ip_name`. SSH stays on browser SSH only
(`ssh_cidr_list_aliases = ["lightsail-connect"]`, no operator CIDRs); release and
restart workflows add a temporary runner /32 lease on top. State lives in the
versioned, encrypted bucket `fusion-tfstate-982030430321` (ap-northeast-1) under
`fusion/stage/lightsail.tfstate`. Do not apply while a release or restart holds an
SSH lease: the public-ports resource owns the whole firewall and would drop it.
Keep the adopted host's tags (`Project=Fusion`, `Environment=staging`) through
the `tags` variable: the GitHub deploy role's policy
(`github-deploy/policy.json`) only allows instances carrying them.

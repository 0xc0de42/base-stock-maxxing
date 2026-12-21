# Fusion staging — Lightsail Tokyo

Account 982030430321. Ubuntu 24.04, medium_3_0 (2 vCPUs, 4 GB RAM, 80 GB SSD, $24/month before taxes/overages). A static IPv4 is attached. Unlike EC2, stopping a Lightsail instance does not stop bundle charges. No application port is public initially.

## Provisioning and state

Use an authenticated AWS provisioning role, not root. This Terraform root is deliberately isolated from production and uses local state until a shared backend is chosen. Run from infra/staging:

```sh
terraform init
terraform fmt -check
terraform validate
```

If the server was launched via the AWS API, **import it first**, never apply a create plan over an existing server:

```sh
terraform import aws_lightsail_instance.staging fusion-staging-tokyo
terraform import aws_lightsail_static_ip.staging fusion-staging-tokyo-ip
terraform import aws_lightsail_static_ip_attachment.staging fusion-staging-tokyo-ip
terraform import aws_iam_role.staging_ssm fusion-staging-tokyo-ssm
terraform import aws_iam_role_policy_attachment.staging_ssm 'fusion-staging-tokyo-ssm/arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore'
terraform plan -out=staging.tfplan
```

The public-port resource has no documented import method; its first apply reconciles the firewall to browser SSH only. Review the plan: no instance replacement, no resource duplication. User data is launch-only and ignored after import; the API-provisioned host may additionally have one-time SSM enrollment at launch. Never commit activation codes/state. Terraform provider tooling must be validated before applying.

## Host & application

The launch script installs Docker + Compose v2, Git, 2 GB swap and writes /var/lib/fusion-bootstrap/ready once verified. It does not start a demo or load secrets.

Existing feat/refactor compose.yaml has Anvil, bootstrap, backend, frontend, populate; services share Anvil's network namespace and fork-cache/demo-catalog/demo-state/demo-metadata volumes. Its current all-in-one Dockerfile also builds Next.js. For this 4 GB staging host, build images on GitHub Actions, not the server. The desired next step is split staging compose (Anvil/bootstrap/backend; frontend on Vercel). Do not run the old full demo as if it were the final staging topology. Keep an archive-capable Base RPC URL and credentials in an untracked, protected environment file or runtime secret store. Neither 8545 nor the backend port should be exposed directly; configure authenticated TLS ingress/proxy once the team provides the domain and access policy.

## Remote administration

SSM on Lightsail is hybrid enrollment (mi-*), not EC2 instance profiles. The dedicated role permits standard managed-instance operations only. Create a one-use short-lived activation outside Terraform and enroll from browser SSH if needed (follow the current AWS hybrid Linux docs). Do not put its code in Git or Terraform state. SSM hybrid Run Command/Session Manager can incur usage charges. If the API-provisioned host has already enrolled, do not register again.

Check AWS instance state, SSM Online, then on the host:
```sh
sudo cloud-init status --wait
sudo test -f /var/lib/fusion-bootstrap/ready
sudo docker version
sudo docker compose version
free -h
df -h /
```

[Lightsail console](https://lightsail.aws.amazon.com/ls/webapp/home/instances)

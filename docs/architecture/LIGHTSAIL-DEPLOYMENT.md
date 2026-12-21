# Lightsail staging deployment access

This runbook describes the prepared transport for deploying Fusion staging from
GitHub-hosted Ubuntu 24.04 runners. As of 21 December 2026, the running AWS release
was deployed manually; workflow integration and a successful master deployment
still require verification. The intended pipeline performs container builds,
validation and browser tests on the runners, then has the Lightsail host pull
the reviewed release and run its backend, gateway and persistent Anvil fork.

## AWS identity

- Account: `982030430321`
- Region: `ap-northeast-1`
- Instance: `fusion-staging-tokyo`
- Role: `arn:aws:iam::982030430321:role/fusion-staging-github-deploy`
- Inline policy: `FusionStagingLightsailDeploy`
- OpenID Connect provider: `token.actions.githubusercontent.com`
- Audience: `sts.amazonaws.com`
- Subject: `repo:0xc0de42/base-stock-maxxing:ref:refs/heads/master`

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

Only run this transport after validation and image/frontend artifact creation
have succeeded. Keep the ingress interval short. The deployment itself uses the
existing host release script and persistent volumes; the transport does not
reset the fork, change its state generation or restart its tunnels.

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
region, state directory and run/attempt identity.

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

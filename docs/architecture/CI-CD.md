# CI and Lightsail release boundary

## Checks

GitHub Actions runs the following workflows:

| Workflow | Trigger | Responsibility |
| --- | --- | --- |
| `fast.yml` | Every non-master branch push; manual | Node 22 on Ubuntu: locked dependency installation, backend/shared/tools/frontend types, all unit suites, repository checks. |
| `validate.yml` | PRs targeting master, master pushes; manual | Full application validation, local-chain integration, startup/configuration checks, Chromium/Firefox loader hydration, and a Linux amd64 Docker build. |
| `compatibility.yml` | Nightly on the default branch; manual | Full validation on Ubuntu/macOS and Node 22/24. |
| `terraform.yml` | Feature/fix/refactor/master pushes, PRs targeting master; manual | Formatting, backend-free initialization, schema validation, and mocked infrastructure tests. No apply. |
| `deploy-lightsail.yml` | Called only after successful master-push release checks | Publish the built image to GHCR, then update the existing Lightsail backend runtime over pinned SSH. |

`Release checks` is the aggregate application/infrastructure check. It fails if
full validation, the image build, or the reusable Terraform validation fails or
is cancelled/skipped. Require this check in the master branch rules and require
PRs before merging. These repository settings are not applied by committing
workflow YAML. Nightly checks do not replace the master gate.

The fast lane deliberately excludes Solidity compilation/testing, application
builds and browser installation. Those run in the full gate. npm caches are keyed
by all three lockfiles; dependency installation still uses `npm ci`. Superseded
branch CI runs are cancelled. Master runs and production rollouts are serialized
without cancelling an active rollout. There is no configured application lint
command yet.

Browser coverage in this workflow is specifically the self-contained loader
hydration test, not full wallet/application end-to-end coverage. The existing
`qa:fork` scenarios require a separately bootstrapped, funded Base fork and are
not yet automated here. A successful `Release checks` result is not evidence that
those scenarios or a deployed host passed. The Docker job exports a single amd64
image; the master release publishes that artifact without rebuilding it. The
rollout shell has isolated integration tests for successful release selection,
retry behavior, missing configuration/state volumes, and pull/startup/health
failures. These tests use a Docker adapter and do not access a live host.

## Vercel frontend

The user identifies the existing frontend as the [Vercel fusion project](https://vercel.com/gil7788s-projects/fusion).
Lightsail owns only Anvil, the catalog backend and the authenticated gateway.
The release command explicitly starts those three services and does not move
the frontend to Lightsail or create another Vercel project.

The Vercel connection can list the `gil7788s-projects` team, but lookup of
`fusion` returned 404 and a project-name search returned no matches during this
change. Its repository link, production branch and release checks are therefore
unverified. No live Vercel settings were changed.

Vercel's production branch needs to match `master` in this repository. Its
production deployment checks must include both `Release checks` and the actual
Lightsail rollout check for the same commit, so a frontend build cannot go live
ahead of a failed backend rollout. Select the emitted check names in Vercel after
the workflows have run. YAML in this repository does not enable those Vercel
settings. Use backward-compatible API changes because the two hosts do not switch
atomically. Vercel functions must reach the authenticated gateway through HTTPS;
Anvil and the backend must remain private. End-to-end gateway/authentication and
frontend checks remain necessary before declaring the combined release healthy.

## Deployment boundary

[Lightsail infrastructure](AWS-LIGHTSAIL.md) supplies host identity through
`terraform output -json backend`: instance name, region, public IP, username and
bundle. Terraform resource provisioning and application rollout are separate
operations. Application CI never runs Terraform apply.

This checkout does not contain the split runtime's `deploy/` directory or gateway
build. The local `feat/split-dev-stage` branch contains that runtime with
`SPLIT_IMAGE` selection and persistent chain/catalog volumes. The release job
fails before publishing unless both Compose definitions are present and the
built image contains `/app/backend/dist/gateway.cjs`. Integrate that runtime
before expecting master deployment to succeed. The current demo image is not
silently substituted for it.

A working deployment connection also needs an actual provisioned host and a
route permitted by its restricted SSH firewall. Standard GitHub-hosted runners
do not have a single fixed source IP. Do not broaden SSH access or run untrusted
branch CI on the production machine to work around that boundary.

## One-time deployment configuration

Provision the intended Terraform instance separately, then read its `backend`
output. Configure the GitHub `production` environment to allow only master.
Configure the following values directly in GitHub; never put private keys into
Terraform variables or the repository:

| Setting | Location | Value |
| --- | --- | --- |
| `LIGHTSAIL_DEPLOY_RUNNER` | Repository variable | A dedicated deployment runner label with a fixed egress IPv4 /32 included in Terraform `ssh_cidrs`. This may be a hosted runner with static IP or a separate managed runner; never the application host. |
| `LIGHTSAIL_HOST` | Production environment variable | Terraform `backend.public_ip`. |
| `LIGHTSAIL_USER` | Production environment variable | Terraform `backend.username`, or a separately provisioned deployment account. |
| `LIGHTSAIL_SSH_KEY` | Production environment secret | Private key authorized for that account. |
| `LIGHTSAIL_KNOWN_HOSTS` | Production environment secret | Host key verified independently for the static IP; no trust-on-first-use scan in CI. |

The deployment runner needs Bash, OpenSSH and support for the checkout action.
The instance needs Docker/Compose, Bash and `flock`; the deployment account must
be able to use Docker and write `/opt/base-stock`. Authenticate the host to GHCR
with read-only package access if the image is private. CI publishes using its
job-scoped GitHub token; it does not send that token to the instance.

The host must already contain:

- `/opt/base-stock/env/stage/{compose,anvil,backend,gateway}.env`, populated with
  the split runtime's reviewed settings and secrets. `stage` is the existing
  runtime's remote-environment name; the GitHub release environment is
  `production`. Configure TLS/authenticated ingress separately.
- `/opt/base-stock/bin/anvil`, the verified executable used by the runtime.
- Existing, initialized `fusion-lightsail_chain` and `fusion-lightsail_catalog`
  Docker volumes, with matching chain/deployment/catalog state. Run first-time
  bootstrap or migration separately using the `fusion-lightsail` Compose project
  name. CI never seeds, destroys, or migrates these volumes.

Each release copies its matching Compose definitions into
`/opt/base-stock/releases/<commit>/deploy`, links the host environment directory,
pulls the published digest, and runs Compose with `--no-build --wait`. It then
executes the backend readiness check before updating `/opt/base-stock/current`
and retaining the previous healthy release at `/opt/base-stock/previous`.
The selected digest is stored in each release's `image` file. A host lock also
prevents concurrent rollouts outside GitHub's concurrency group.

On failure, the workflow fails and retains the previous healthy release pointer.
This does **not** automatically undo containers already updated by Compose.
After confirming state compatibility, an operator can reapply the previous
release's Compose definitions with `SPLIT_IMAGE` set to that release's `image`
value and the same project name/environment file, then verify readiness. No
automatic state rollback, volume deletion, Terraform apply or GCP teardown occurs.
Backups and restoration must be verified independently. Backend readiness and
Compose process checks do not yet verify public TLS, Vercel OIDC, wallet flows,
or browser-to-backend behavior.

GitHub documents the relevant [environment and concurrency controls](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/control-deployments).

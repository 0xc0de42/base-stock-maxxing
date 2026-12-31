# CI and staging release boundary

## Events and compute

This branch uses one application validation workflow. All validation and image
builds run on GitHub-hosted Ubuntu 24.04 with Node 22.

| Event | Behavior |
| --- | --- |
| Feature branch push without an open PR | No Actions CI run. |
| PR targeting `master`: opened, synchronized, or reopened | One `Validate` run for the PR merge revision. Only the jobs its changed files require run ([job selection](#job-selection)). Base fork acceptance and vendor access do not run. A report comment is posted on the PR. |
| Add the `preview` label to a same-repository PR targeting `master` | Run [PR frontend preview](#frontend-fixture-preview) once for that merge revision. |
| Push to `master` | Run all validation. Check vendor access and release the validated image when the staging decision calls for deployment and the gate succeeds. Base fork acceptance does not run until staging is stable. |
| Weekly schedule (Monday 00:00 UTC, `master`) | Every validation job and Base fork acceptance, without vendor access; opens a weekly report issue. It cannot deploy staging. |
| Manual `Restart staging Anvil` dispatch on `master` | Handles the [first cutover](INDEXER-CUTOVER.md), `upstream`, `config`, `version` and `recover` ([Lightsail deployment](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart)). Refused from any other ref. Shares the release concurrency group. |
| Manual `Validate` dispatch on `master` | Every validation job without Base fork acceptance or vendor access; it cannot deploy staging. With `weekly_report`, it runs Base fork acceptance and opens a weekly report issue (for a missed or repeated weekly run). |

Terraform validation is a reusable job in the same workflow. There is no
operating-system/Node matrix. Scheduled runs use the workflow on `master` and
may start late. A newer PR update cancels its older
validation run. Master runs and staging deployment runs are serialized without
cancelling a deployment already in progress.

The `Release checks` job compares every job with the run's selection: a
selected job must succeed and an unselected job must be skipped. It fails when
job selection fails, or when a selected job fails, is cancelled or is skipped
(for example after a failed prerequisite). Vendor access is selected only for
master pushes selected for deployment and Base fork acceptance only for weekly runs. Preview publication
has its own workflow and cannot block this gate.
Branch protection is not configured by this change. A successful check is
evidence for its exact tested revision; it is not permission to deploy a
different commit.

## Job selection

`Select validation jobs` diffs a PR merge commit against its base parent, so the
complete PR is classified, not only its latest push. `scripts/ci/change-selection.mts`
maps paths to jobs; every other event selects every job. Any path no rule names
(unknown workflows, root package or TypeScript configuration, shared test helpers, the
script runner) and an empty diff select every job. For Markdown-only changes under `docs/` and the listed root guides,
the selection job runs `npm run repo:check -- --source-only`. It checks
source paths and documentation links without installing Hardhat or frontend
dependencies. All other changes keep the complete tooling checks.

| Changed path | Jobs, besides tooling |
| --- | --- |
| `backend/`, `packages/indexer/`, `scripts/indexer/`, `tests/unit/indexing/` | Backend, integration, image |
| `frontend/` | Frontend, integration, image |
| `contracts/`, `scripts/contracts/` | Contracts, audit, frontend (committed ABIs), integration, image |
| Other `packages/` | Backend, frontend, integration, image |
| `scripts/demo/`, `scripts/deploy/`, `deploy/`, `docker/` | Integration, image |
| `tests/integration/` | Integration |
| Frontend unit tests, browser tests, frontend fixtures and frontend baseline | Frontend |
| `infra/`, Terraform workflow | Terraform |
| Integration group definitions, evidence verification and selection scripts | All integration groups |
| Preview browser and build scripts | Frontend |
| Other `scripts/ci/`, `tests/ci/`, validation and preview workflows | None |
| Markdown in `docs/`, README, AGENTS, THIRD_PARTY_NOTICES | Source checks only, tooling skipped |

Workflow changes also run checksum-pinned actionlint in the selection job.
Every non-PR run includes this check. Deployment workflow changes retain full
validation. Demo and tooling tests run in tooling. Catalog fixtures keep the
image check because the indexer image copies the Clanker logs fixture.

PRs read the Docker build cache. Only pushes to `master` export layers to
GitHub Actions, using `mode=min` and separate scopes for the indexer and
release image. This keeps PR builds from writing competing cache entries.

## Integration selection

The selection summary lists affected groups and groups actually scheduled.
By default every previously selected integration job runs all groups. After
reviewing comparisons, add one group at a time to the GitHub Actions repository
variable `CI_FILTER_GROUPS`, a JSON array such as `["database","reader"]`.
Only listed groups may skip unrelated PRs. Clear the variable to restore
full integration. Unknown or duplicate group names fail selection.

| Group | Checks |
| --- | --- |
| `chain` | Index journal on the local chain |
| `database` | PostgreSQL, recovery and replay |
| `reader` | Independent reader, launch history and restart |
| `wallet` | Restricted wallet and executor registration |
| `runtime` | Split services, fork startup and staging recovery |

The selector unions dependencies across the entire PR. Shared inputs,
unknown paths, integration selection code and non-PR runs keep all groups.
One runner installs dependencies for the selected groups. The integration
job verifies step outcomes and the journal suite record. The release gate
requires that verification to succeed. The report distinguishes missing
evidence from a deliberate skip.

## Validation evidence

Contracts and audit install only the root and contracts lockfiles. Backend,
frontend, tooling and integration install all three trees because tests and
type checks cross package boundaries. Backend owns the bundle builds.

| Job | Checks |
| --- | --- |
| BE · Backend | Backend and catalog types, backend and indexer format checks and lint, catalog, baseline and indexer tests, Fusion, Ponder, reader and migrator builds |
| SC · Smart contracts | Verify committed artifacts, compile and export ABIs, Hardhat tests, bytecode size |
| SC · Audit | Slither baseline check and Foundry fuzz and invariant tests |
| FE · Frontend | Frontend type check, format check and lint, unit tests, production build, Chromium/Firefox loader hydration, [UI faults](SPLIT-RUNTIME.md#when-part-of-the-page-fails), Discover RPC and explicit route selection |
| Tooling | Tooling type check, demo/tooling unit tests, repository layout, host setup, deployment and Vercel preview safety regressions from `tests/ci` |
| Integration | Local chain journal, PostgreSQL isolation, Ponder recovery and replay, balances, reader, wallet, registration, launch and catalog fixtures, direct API, fork startup and deployment recovery |

The audit runs beside the contracts job every time contracts are selected.
The release gate requires both jobs. The audit installs only the root and
contract packages, Foundry v1.5.1 and the hash-locked Python dependencies.
Its status comes from the job result and its logs are in the audit diagnostics.

Integration waits for the backend, contracts, frontend and tooling jobs and is
skipped when any of them fails or is cancelled. A job that change selection
skipped does not block it; integration compiles its own contracts and bundles.
For the journal and indexer fixtures, Hardhat uses native Linux solc 0.8.39
from the [Solidity binary manifest](https://binaries.soliditylang.org/linux-amd64/list.json).
Validate checks the pinned SHA-256 before use. A failed download falls back to
the locked solc-js package. A checksum mismatch fails integration. Keep the
URL, checksum and Hardhat build identifier together when upgrading. Local
builds and the contracts job retain solc-js for production artifact checks.

Base fork acceptance requires all five jobs to succeed.
`npm run validate -- <job>` runs one job's suites; `npm run validate` still runs
the Node suites locally. The audit commands below require additional tools.

The [indexer fixture commands](INDEXER-RUNTIME.md#run-the-isolated-v5-fixture)
cover the separate integration steps beyond `npm run validate -- integration`.
They use disposable databases and local test chains. Check the recorded
evidence separately from populated recovery and vendor verification.

Backend validation installs the root and contract packages. The catalog tests
load Solidity from the contracts package. Frontend tests also need that package.
The tooling job runs npm's install-time audits for all three dependency trees.
Other validation jobs skip duplicate npm audit and funding requests. Playwright
installs the Chromium headless shell for validation, previews and staging.
Frontend validation also installs Firefox.

The [evidence uploader](../../.github/actions/validation-evidence/action.yml)
keeps `steps.json`, the available `suites.jsonl` and the revision in
`validation-<job>-<attempt>` for seven days. The report downloads these small
artifacts and picks the newest attempt per job, so a partial rerun can still
use earlier successful jobs. Missing required evidence fails reporting.
Logs and test outputs use `diagnostics-<job>-<attempt>`. Successful PR jobs
retain diagnostics for one day and successful master pushes for three days.
Failed, cancelled, weekly and manual jobs keep seven days. The Base fork and
deployment evidence retain their existing lifetimes.

The [release Dockerfile](../../docker/Dockerfile) builds the contract fixtures
before copying application dependencies. Only contract manifests, Hardhat
configuration and Solidity sources enter that stage. Root and frontend installs
use package manifests and lockfiles before the application sources are copied.
The image verification still runs Hardhat as the deployment user.

### Contract audit and artifact review

Use Node 22, Foundry v1.5.1 and an activated Python 3.12 virtual environment.
After the usual repository setup, run these commands from the root.

```sh
python -m pip install --require-hashes -r contracts/audit/requirements.txt
npm --prefix contracts run check:abi
npm --prefix contracts run audit:slither
npm --prefix contracts run test:forge
```

`check:abi` compiles with Hardhat and compares each production artifact and
the manifest before any export. For an intentional change, regenerate with
`npm --prefix contracts run export`, review the diff and commit it alongside the
source. Remove obsolete exports. Foundry uses the same compiler configuration.
On Monday and on manual weekly reports, `FOUNDRY_PROFILE=weekly` increases
the fuzz iterations and the number and depth of invariant sequences.

Slither checks High and Medium findings for the supported production scope in
`contracts/slither.config.json`. A new location, increased count or tool version
mismatch fails the job. A decrease produces a notice because Slither 0.11.6
can omit a known result between runs. Reproduce locally and inspect the named
check, function, callers and relevant guarantees. For a false positive or an
intentional behavior, document the exact protection or rationale, verdict and
count in `contracts/audit/slither-baseline.json`. Review changes individually.
Report a real vulnerability privately. Never add it to the baseline or publish
its reproduction in a PR, log or issue.

The separate `Base fork acceptance` job runs in the weekly run. It executes the USDT
router test on a pinned Base fork, then `npm run demo:smoke` on a separate
fresh fork at a finalized Base block. The three-basket smoke preset
uses a disposable DEV project with the Clanker source disabled. It needs
the Base archive secret for Anvil and never uses the AWS staging node.
Report this evidence separately from the synthetic launch tests and
staging restore rehearsal.

The fork coordinator creates per-run Compose projects on the runner. It checks
Base block 68001374 against the existing fixture hash, then writes only to
loopback Anvil nodes. That disposable test pin is distinct from the persistent
staging fork. Both disposable projects are removed
after failures. A final workflow cleanup selects only their exact Compose
labels, including on cancellation. The job uploads a bounded evidence
projection and redacted diagnostics, never the raw archive-bearing logs.

The Docker job builds the combined Linux amd64 deployment image.
It also checks private indexer, reader and migrator targets on full runs,
package, deployment and Docker changes and edits to the two copied JSON
inputs. Frontend-only edits skip these private targets. For master releases,
it uploads the deployment image
as `release-image-${{ github.run_attempt }}`; the publication job consumes the
artifact from that same attempt rather than rebuilding source after validation.

To retry a staging release, use **Re-run all jobs** on the master `Validate`
run. This rebuilds and validates the image and captures a fresh staging handoff
for the new attempt. Do not re-run only the deployment/failed jobs or rename
an earlier image or handoff to satisfy an attempt-specific download. A missing
current-attempt artifact must stop the release; complete any recorded recovery
before starting another rollout.

## CI report

The `CI report` job runs after every other job, whatever their outcome, and
lists each check under BE (backend, tooling, image, infrastructure), FE
(frontend) or SC (smart contracts). `scripts/ci/report-model.mts` owns that
categorization; a check without a recorded result is shown as not run, never
as passed. The report links to `fusion.jitterlabs.xyz`, which serves the latest
master staging release. The preview workflow publishes its own link in its
run summary.

- PRs: one comment per PR, marked `<!-- fusion-ci-report -->` and updated in
  place on each push. PRs from forks get no comment.
- Weekly: a new issue with the same report plus the last seven days of
  non-merge commits on `master`, tagged by the areas they touch.
- Master and plain manual runs: the job summary only.

The job installs dependencies before it receives the token, and holds only
`issues: write` and `pull-requests: write`. Commit subjects and author names
are escaped and their `@` mentions disabled.

## Staging release decision

Every master push still validates the full revision. The selection summary
shows the target, the last verified rollout SHA when known, and the reason
for deploying or skipping. One decision controls the archive check, the
release image upload, the gate and the reusable staging workflow. Immediately
before activation the rollout checks that the target is still the tip of
`master`. A newer push supersedes the old release.

By default the workflow only observes possible skips. Enable
`CI_SKIP_DOCS_DEPLOY=true` as a repository variable after verifying the
recorded SHA against staging and confirming that this workflow is the
only writer. Clear it before any out-of-band release or rollback. The
workflow reads GitHub job history and cannot observe manual host changes.

A successful rollout records its SHA in the final `Record verified staging revision`
step. Selection examines the current and up to nine preceding master push
runs. Only successful, matching, single-attempt rollouts count. It can
traverse successful runs with an explicit documentation skip. A failed,
retried or overlapping release, incomplete history, missing marker, or
unavailable GitHub API keeps deployment enabled.

Skipping requires a verified ancestor and a nonempty, documentation-only
diff from that ancestor to the target, including both paths of renames.
CI edits still deploy. Manual and scheduled validation cannot deploy.

## Vendor access and configuration

The separate `Deployment access` job checks historical Base RPC reads. It does not check out the
application or install its dependencies. It runs only for pushes to `master` selected for deployment,
so an archive outage cannot block PR validation; it still blocks the staging release. Its inline workflow is still reviewed code; this
is not a permission boundary for arbitrary untrusted workflow edits. A staging release
does not use Vercel. Only the fixture preview does.

| Binding | GitHub location | Purpose |
| --- | --- | --- |
| `VERCEL_TOKEN` | Repository secret | Publish and expire previews in the existing Fusion Vercel project. |
| `VERCEL_ORG_ID` | Repository variable | Owning Vercel team. |
| `VERCEL_PROJECT_ID` | Repository variable | `prj_6tdL8I7iKYXqXnfEOxu42k1k0SWp`. |
| `STAGING_LIGHTSAIL_INSTANCE` | Repository variable | Lightsail instance that releases and manual restarts connect to. Required, without a default ([serving instance](LIGHTSAIL-DEPLOYMENT.md#serving-instance)). |
| `BASE_FORK_UPSTREAM_RPC_URL` | Repository secret | Full HTTPS Base archive RPC URL. |
| `STAGING_BASE_FORK_UPSTREAM_RPC_URL` | Repository secret | Staging Alchemy archive URL. Only the manual Anvil restart workflow reads it, to render the host's `anvil.env` ([manual restart](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart)). |

Only setting names and safe project metadata are logged. The Vercel API payload
can contain protection credentials and must never be dumped or uploaded.

The AWS deployment identity is described in
[Lightsail deployment access](LIGHTSAIL-DEPLOYMENT.md). It uses GitHub OIDC with
an exact master-branch subject. The prepared transport obtains temporary
Lightsail SSH credentials and API-pinned host keys, opens only the current
runner's TCP 22 /32, and removes that rule afterwards. It does not need a
persistent AWS access key or SSH private-key secret. Verify transport for each
release using its own run evidence.

## Staging integration boundary

The Preview and master workflows check the current GitHub repository
`investifi/base-stock-maxxing` and immutable repository ID `1488484666`.
For a linked GitHub project, the [Vercel project check](../../scripts/ci/vercel-api.mts)
requires the same repository ID and name. It accepts the previous owner label
`0xc0de42` in Vercel's `link.org` only with that exact binding. The repository
transfer checks leave Vercel settings unchanged. Images come from
`ghcr.io/investifi/base-stock-maxxing` by digest.

**The indexed deployment requires a manual first installation.** A validated
master push can publish an image, but the ordinary release refuses a legacy
or partially switched host at preflight. Complete a [fresh
installation](LIGHTSAIL-DEPLOYMENT.md#fresh-installation) or the [offline handoff and
operator checks](INDEXER-CUTOVER.md) before resuming coordinated releases.
The populated, pruned restore and rollback rehearsal remains outstanding.
Neither validation nor a workflow definition establishes that staging has
switched.

`ENV=STAGING` runs the Next.js build inside the release image on the staging host.
The image is built with the staging application's origin, and `Validate` checks it.
Only `ENV=PREVIEW` targets Vercel. Preview publication still confirms that the old
`fusion-stg.vercel.app` alias exists and stays unchanged, so keep that alias.

[Ordinary releases](LIGHTSAIL-DEPLOYMENT.md#coordinated-release-sequence)
replace only the reader, Ponder, Fusion and Next.js with one matched image. Compatible
migrations and publication run as dedicated jobs. The existing fork, index
generation, PostgreSQL, Caddy and all external volumes remain in place.
Failed handover restores the previous application containers with a new credential. A [post-commit batch](LIGHTSAIL-DEPLOYMENT.md#demo-batch-per-release)
failure makes the job fail while the release stays committed. Keep Anvil and
ingress changes in the manual workflow.

The [historical baseline run](https://github.com/investifi/base-stock-maxxing/actions/runs/50819509287/job/156838198293)
checked HTTP, chain 31337 and desktop/mobile behavior without moving the
alias. It establishes neither the source commit nor the indexed deployment.

## Frontend fixture preview

`ENV=PREVIEW` selects a separate static entry that mounts the same Fusion view
as staging over an in-memory sample market. To request a preview, create the
`preview` repository label if absent and apply it to a reviewed same-repository
PR targeting `master`. The label starts a check for frontend or shared UI changes. Only PRs with those inputs build and publish. Later pushes
do not refresh the preview. The publisher checks that the label is still
present and the PR revision is current. Workflow retries cannot republish.
Remove and reapply the label to request a new run without rerunning validation. The verified URL and tested commit
appear in the `PR frontend preview` run summary. Fork PRs cannot publish.
The workflow receives no staging backend or RPC credentials.

[Preview cleanup](../../scripts/ci/expire-previews.mts) runs after publication
and on PR close. The close workflow starts a runner to preserve validation
cancellation. For an unlabeled PR it checks all pages of issue events. Only
a confirmed close or merge with no label history skips checkout, setup and
Vercel access. Removed labels and unavailable history keep cleanup enabled.
This check requires Bash and jq, also used in the cleanup regression test.
Preview static files and successful browser evidence live for one day.
Failed browser evidence stays available for seven days.

Each project keeps its newest ready tagged preview until it
is three hours old, measured from readiness, or until superseded or closed.
The scheduled sweep checks both projects every three hours at 17 minutes past
the hour UTC. A preview can remain available for nearly six hours plus any
scheduler delay. Untagged, staging and production deployments are excluded.

The preview (`frontend/src/fusion/preview`) is a standalone app. `seed.ts` creates
sample stocks, Clanker tokens and vaults, so every launch tab has rows, and one
connected wallet with 10,000,000 USDC. `market.ts` holds that state in memory and
applies the vault rules. A visitor can launch a vault, buy, sell and quick buy;
each action changes only this memory, and a reload starts again. The screens are
the ones staging uses, over three stand-ins: `network.ts` answers the app's own
API calls inside the page and rejects every other request, `client.ts` replaces
the trading client's quotes and transactions, and `provider.ts` answers the few
remaining chain reads. The sample wallet has no key and cannot sign. These
stand-ins are not evidence of contract, RPC or real wallet behavior.

The frontend validation job runs the desktop and mobile fixture checks without
credentials on every selected frontend build. It produces no publishable
manifest. A label request independently builds and verifies its own revision
before publication. It accepts only static assets and verifies the deployed
bytes against the build manifest. The published preview keeps the public Google
Fonts dependency. The browser check answers the Google Fonts stylesheet with an
empty one and blocks every other external request, so it never depends on
Google and its screenshots use fallback fonts. Application API, RPC and wallet
traffic is forbidden. Publication
checks the still-open PR's tested merge revision and source head and leaves the
staging alias alone. The browser check walks the whole path on desktop and
mobile: scroll to the last market, quick buy, buy, sell, open every launch tab,
launch a vault and find it listed first. It fails on any application or wallet
request. A notice above the page says that the tokens and wallet are samples.

If the Vercel CLI exits unsuccessfully, `PREVIEW_CLI_UPLOAD_FAILED` reports
the exit status when available, the last recognized phase and a fixed reason
such as `git-author` or `project-settings`. An unfamiliar message produces
`unclassified`. Raw CLI output stays private. Only a successful run that
verifies the published files establishes a preview URL.

## Infrastructure ownership

Application CI validates Terraform but never runs Terraform apply, reprovisions
the instance, changes DNS, or deletes persistent volumes. AWS role policy source
records the bootstrapped identity; importing that role into Terraform is a
separate ownership step. Production remains deferred.

[Lightsail infrastructure](AWS-LIGHTSAIL.md) and the [operator checks](MANUAL-STAGING.md)
describe the host and expected runtime. The deployment access runbook describes
the prepared transport and recovery from an interrupted runner.

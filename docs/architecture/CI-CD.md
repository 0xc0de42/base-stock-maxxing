# CI and staging release boundary

## Events and compute

This branch uses one application validation workflow. All validation and image
builds run on GitHub-hosted Ubuntu 24.04 with Node 22.

| Event | Behavior |
| --- | --- |
| Feature branch push without an open PR | No Actions CI run. |
| PR targeting `master`: opened, synchronized, or reopened | One `Validate` run for the PR merge revision. Only the jobs its changed files require run ([job selection](#job-selection)), including the frontend fixture preview when frontend inputs change. Base fork acceptance and vendor access do not run. A report comment is posted on the PR. |
| Push to `master` | Run every validation job and vendor access for the merged revision; call staging deployment only after all release gates pass. Base fork acceptance does not run until staging is stable. |
| Weekly schedule (Monday 00:00 UTC, `master`) | Every validation job and Base fork acceptance, without vendor access; opens a weekly report issue. It cannot deploy staging. |
| Manual `Restart staging Anvil` dispatch on `master` | Backs up, reconfigures and restarts the staging fork and its ingress for an `upstream`, `config` or `version` reason ([Lightsail deployment](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart)). Refused from any other ref. Shares the release concurrency group. |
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
master pushes, Base fork acceptance only for weekly runs, and the fixture
preview only for PRs that change frontend inputs. Fork PRs select the preview
but cannot run it, so their gate fails, as before.
Branch protection is not configured by this change. A successful check is
evidence for its exact tested revision; it is not permission to deploy a
different commit.

## Job selection

`Select validation jobs` diffs a PR merge commit against its base parent, so the
complete PR is classified, not only its latest push. `scripts/ci/change-selection.mts`
maps paths to jobs; every other event selects every job. Any path no rule names
(workflows, root package or TypeScript configuration, shared test helpers, the
script runner) and an empty diff select every job. Tooling always runs because
it checks repository layout and type checks every script and test.

| Changed path | Jobs, besides tooling |
| --- | --- |
| `backend/` | Backend, integration, image |
| `frontend/` | Frontend, integration, image, preview |
| `contracts/`, `scripts/contracts/` | Contracts, audit, frontend (committed ABIs), integration, image |
| `packages/` | Backend, frontend, integration, image, preview |
| `scripts/demo/`, `scripts/deploy/`, `deploy/`, `docker/`, `tests/integration/` | Integration, image |
| `infra/` | Terraform |
| `docs/`, root Markdown | None |

Tests and other scripts select the job that runs them, plus the image, which
copies them.

## Validation evidence

The backend, contracts, frontend, tooling and integration jobs run in parallel
on separate runners, each installing every locked package tree (catalog and
frontend tests import contract tooling such as `solc`):

| Job | Checks |
| --- | --- |
| BE · Backend | Backend and catalog type checks, backend format check and lint, catalog unit tests, backend and gateway builds |
| SC · Smart contracts | Verify committed artifacts, compile and export ABIs, Hardhat tests, bytecode size |
| SC · Audit | Slither baseline check and Foundry fuzz and invariant tests |
| FE · Frontend | Frontend type check, format check and lint, unit tests, production build, Chromium/Firefox loader hydration, [UI faults](SPLIT-RUNTIME.md#when-part-of-the-page-fails) in Chromium |
| Tooling | Tooling type check, demo/tooling unit tests, repository layout, deployment transport and Vercel safety regressions from `tests/ci` |
| Integration | Index journal on a local chain, split runtime, fork startup, release failure and recovery |

The audit runs beside the contracts job every time contracts are selected.
The release gate requires both jobs. The audit installs only the root and
contract packages, Foundry v1.5.1 and the hash-locked Python dependencies.
Its status comes from the job result and its logs are in the validation artifact.

Integration waits for the backend, contracts, frontend and tooling jobs and is
skipped when any of them fails or is cancelled. A job that change selection
skipped does not block it; integration compiles its own contracts and bundles.
Base fork acceptance requires all five jobs to succeed.
`npm run validate -- <job>` runs one job's suites; `npm run validate` still runs
the Node suites locally. The audit commands below require additional tools.

The catalog suite includes owned-deadline regressions for stalled metadata and
late promise rejection. Test inventory baselines preserve the original cases
and record additional coverage.

Validation logs and reports are uploaded even when a job fails, as
`validation-<job>-<attempt>`. With `FUSION_SUITE_REPORT` set, `npm run validate`
appends one JSON line per suite; each validation job also records its step
outcomes in `steps.json`. The report marks checks of unselected jobs as skipped. The revision,
event and run identifier accompany the evidence. These jobs have no deployment
credentials.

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
router test on a pinned Base fork, then V6 browser/operator acceptance
and replay. It needs the Base archive secret and never uses the AWS staging
node. This job has not yet completed successfully; its results must be reported
separately from unit tests, mocked fork-startup checks and loader hydration.

The fork coordinator creates per-run Compose projects on the runner. It checks
Base block 68001374 against the existing fixture hash, then writes only to
loopback Anvil nodes. That disposable test pin is distinct from the persistent
staging fork. The four personal wallets are funded only with explicit
`ENV=DEV`; CI funds its test accounts. Both disposable projects are removed
after failures. A final workflow cleanup selects only their exact Compose
labels, including on cancellation. The job uploads a bounded evidence
projection and redacted diagnostics, never the raw archive-bearing logs or
V6 evidence directories. V6 closeout covers snapshot restoration, not staging
state preservation across a serialized restart.

The Docker job builds one Linux amd64 image. On master, it uploads that image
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
as passed. The report links the PR fixture preview, when one was published, and
`fusion-stg.vercel.app`, which serves the latest master staging release rather
than the PR.

- PRs: one comment per PR, marked `<!-- fusion-ci-report -->` and updated in
  place on each push. PRs from forks get no comment.
- Weekly: a new issue with the same report plus the last seven days of
  non-merge commits on `master`, tagged by the areas they touch.
- Master and plain manual runs: the job summary only.

The job installs dependencies before it receives the token, and holds only
`issues: write` and `pull-requests: write`. Commit subjects and author names
are escaped and their `@` mentions disabled.

## Vendor access and configuration

The separate `Deployment access` job checks the existing Fusion Vercel project
through its API and checks historical Base RPC reads. It does not check out the
application or install its dependencies. It runs only for pushes to `master`,
so a vendor outage cannot block PR validation; it still blocks the staging release. Its inline workflow is still reviewed code; this
is not a permission boundary for arbitrary untrusted workflow edits.

| Binding | GitHub location | Purpose |
| --- | --- | --- |
| `VERCEL_TOKEN` | Repository secret | Access the existing Fusion Vercel project. |
| `VERCEL_ORG_ID` | Repository variable | Owning Vercel team. |
| `VERCEL_PROJECT_ID` | Repository variable | `prj_6tdL8I7iKYXqXnfEOxu42k1k0SWp`. |
| `BASE_FORK_UPSTREAM_RPC_URL` | Repository secret | Full HTTPS Base archive RPC URL. |
| `STAGING_BASE_FORK_UPSTREAM_RPC_URL` | Repository secret | Staging Alchemy archive URL. Only the manual Anvil restart workflow reads it, to render the host's `anvil.env` ([fork runtime](FORK-RUNTIME.md#staging-archive-provider-exception)). |

Only setting names and safe project metadata are logged. The Vercel API payload
can contain protection credentials and must never be dumped or uploaded.
Archive failures do not prevent the independent Vercel access check from running.

The AWS deployment identity is described in
[Lightsail deployment access](LIGHTSAIL-DEPLOYMENT.md). It uses GitHub OIDC with
an exact master-branch subject. The prepared transport obtains temporary
Lightsail SSH credentials and API-pinned host keys, opens only the current
runner's TCP 22 /32, and removes that rule afterwards. It does not need a
persistent AWS access key or SSH private-key secret. Actual transport execution
remains unverified until a trusted master deployment runs.

## Current staging integration boundary

The live application is still the
[manual staging deployment](MANUAL-STAGING.md). Its source,
`feat/split-dev-stage@d1adc1a`, is integrated with the CI changes, preserving
the refactor's renamed modules and both branches' regression tests. The staging
workflow publishes the validated image artifact, captures the current host
contract, builds a matching Vercel candidate, and coordinates container and
frontend handover. The first actual master-triggered release is still pending;
the presence of deployment code is not evidence that it has run successfully.

Do not merge an incomplete release workflow merely because unrelated unit
tests pass. Do not substitute the older combined demo image for the running
split backend. The existing deployment failure checks deliberately refuse
missing split-runtime files and gateway output.

The gateway's OIDC policy requires Vercel's Preview identity. Both application
profiles (`ENV=PREVIEW` and `ENV=STAGING`) therefore use Vercel's Preview target;
they remain distinct through exact Fusion environment and commit metadata.
Staging handover assigns the verified deployment to the stable custom alias;
it does not promote to Vercel Production. Real desktop/mobile checks run at the
stable origin because the frontend intentionally accepts that origin only.

The required runtime boundary is:

- Vercel hosts the frontend at `fusion-stg.vercel.app`.
- Lightsail hosts Anvil, backend, authenticated gateway and the Caddy TLS
  ingress together.
- `ENV=STAGING` selects the remote environment. Deployment tooling derives the
  internal `APP_ENV=stage` compatibility binding; the operator does not choose a
  second environment. Preflight also recognizes the existing manual containers
  that predate `ENV` forwarding. New application containers must receive it.
- Existing chain, catalog and cache volumes persist through releases. A release
  never performs initial funding, fresh bootstrap, state reset or migration.
- Normal application releases retain the running Anvil and Caddy containers,
  including their process identity and network namespace. Preflight requires the
  host bindings to match the fixed origins `https://api-stg.jitterlabs.xyz` and
  `https://rpc-stg.jitterlabs.xyz`, and verifies them against the local chain
  before any application mutation. Ingress changes are never part of a release.
- The gateway authorizes exact Vercel deployment IDs. Keep the current ID
  authorized while verifying a candidate, then promote only that verified
  candidate to the stable alias.
- A failed rollout restores the prior frontend alias and actual application
  containers from their recorded immutable images and rendered configuration.
  Host phase records support recovery after an interrupted runner. Anvil and
  its volumes are never restored, reset, or upgraded by an application release.
  Anvil and Caddy restart only through the manual `staging-anvil.yml` workflow.
- After commit, a release appends one tagged demo batch to the same fork and
  records its manifest, but only if contracts or demo code changed since the
  last completed batch
  ([rule](LIGHTSAIL-DEPLOYMENT.md#demo-batch-per-release)). The batch is a separate step after the release: a
  failed batch turns the workflow red and never rolls back the release
  ([which step failed](LIGHTSAIL-DEPLOYMENT.md#demo-batch-per-release)).

The coordinator checks that the fork generation and pin are unchanged, the
previous canonical block is still present, and the head has not gone backwards.
It records Anvil's binary and image identity and verifies that Anvil and Caddy
retained their container IDs, start times and restart counters. Backend
and gateway are the only services recreated. The old Vercel deployment remains
authorized during handover; finalization authorizes only the verified candidate.
The release pointer advances only after final stable-alias verification.

The Vercel helper modules validate candidate project, commit, target and metadata;
preserve and verify the current alias; and perform HTTP plus desktop/mobile
smoke checks with origin-scoped automation access. Their existence does not
establish that a candidate has been published or assigned to the stable alias.
Regression checks and actual deployment remain separate verification steps.
The temporary read-only `Current staging baseline` diagnostic completed in
[run 50819509287](https://github.com/0xc0de42/base-stock-maxxing/actions/runs/50819509287/job/156838198293)
and has been removed from the workflow. It verified HTTP, chain 31337 and
desktop/mobile behavior with zero recorded errors and an unchanged alias;
the inherited Preview variable and domain observations were empty. This
observation did not publish or modify a deployment and does not attest its
source commit. Exact candidate identity and release smoke checks remain required.

## Frontend fixture preview

`ENV=PREVIEW` selects a separate static entry that mounts the same Fusion view
as staging over an in-memory sample market. The reusable preview workflow runs for
same-repository PRs and must pass before that PR's release gate succeeds. It
does not inherit staging backend or RPC credentials. Ordinary Vercel Git
previews are not evidence of this frontend-only profile.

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

The static preview tooling builds on GitHub and checks desktop/mobile behavior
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
The first successful
preview publication still requires actual runner evidence; source integration
alone does not establish a deployed URL.

## Infrastructure ownership

Application CI validates Terraform but never runs Terraform apply, reprovisions
the instance, changes DNS, or deletes persistent volumes. AWS role policy source
records the bootstrapped identity; importing that role into Terraform is a
separate ownership step. Production remains deferred.

[Lightsail infrastructure](AWS-LIGHTSAIL.md) and the manual staging record
describe the current host and runtime. The deployment access runbook describes
the prepared transport and recovery from an interrupted runner.

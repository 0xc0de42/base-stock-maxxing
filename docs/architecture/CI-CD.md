# CI and staging release boundary

## Events and compute

This branch uses one application validation workflow. All validation and image
builds run on GitHub-hosted Ubuntu 24.04 with Node 22.

| Event | Behavior |
| --- | --- |
| Feature branch push without an open PR | No Actions CI run. |
| PR targeting `master`: opened, synchronized, or reopened | One `Validate` run for the PR merge revision, including the frontend fixture preview. Base fork acceptance does not run. A report comment is posted on the PR. |
| Push to `master` | Validate the merged revision; call staging deployment only after all release gates pass. Base fork acceptance does not run until staging is stable. |
| Weekly schedule (Monday 00:00 UTC, `master`) | Full validation including Base fork acceptance; opens a weekly report issue. It cannot deploy staging. |
| Manual `Restart staging Anvil` dispatch on `master` | Backs up, reconfigures and restarts the staging fork and its ingress for an `upstream`, `config` or `version` reason ([Lightsail deployment](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart)). Refused from any other ref. Shares the release concurrency group. |
| Manual `Validate` dispatch on `master` | Full validation without Base fork acceptance; it cannot deploy staging. With `weekly_report`, it runs Base fork acceptance and opens a weekly report issue (for a missed or repeated weekly run). |

Terraform validation is a reusable job in the same workflow. There is no
operating-system/Node matrix. Scheduled runs use the workflow on `master` and
may start late. A newer PR update cancels its older
validation run. Master runs and staging deployment runs are serialized without
cancelling a deployment already in progress.

The `Release checks` job fails when any required validation, image,
infrastructure or vendor-access job fails, is cancelled or is skipped. Base fork
acceptance must pass in weekly runs and be skipped in every other run. Same-repository PRs also
require the fixture preview to pass. The preview job is
intentionally skipped for master pushes and manual validation; the release gate
checks that distinction explicitly.
Branch protection is not configured by this change. A successful check is
evidence for its exact tested revision; it is not permission to deploy a
different commit.

## Validation evidence

The full validation job installs locked dependencies and executes backend,
catalog, tooling and frontend type checks; catalog/frontend/demo/tooling unit
tests; contract tests; local-chain integration; repository integrity; application
builds; fork-startup contracts; release failure tests; and Chromium/Firefox
loader hydration. Deployment transport and Vercel safety regressions run
explicitly from `tests/ci`.

The catalog suite includes owned-deadline regressions for stalled metadata and
late promise rejection. Test inventory baselines preserve the original cases
and record additional coverage.

Validation logs and reports are uploaded even when a job fails. With
`FUSION_SUITE_REPORT` set, `npm run validate` appends one JSON line per suite;
the validate job also records its step outcomes in `steps.json`. The revision,
event and run identifier accompany the evidence. These jobs have no deployment
credentials.

Two existing optional live-fork cases remain skipped in the ordinary unit
inventory. The separate `Base fork acceptance` job explicitly executes their
live invocations, all 33 native scenarios, and V6 browser/operator acceptance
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
application or install its dependencies. It runs only for same-repository PRs
and non-PR validation events. Its inline workflow is still reviewed code; this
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
- After commit, each release appends one tagged demo batch to the same fork
  and records its manifest. A failed batch is a workflow warning and never
  rolls back the release.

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

`ENV=PREVIEW` selects a separate static entry that mounts the existing Fusion
view with deterministic sample data. The reusable preview workflow runs for
same-repository PRs and must pass before that PR's release gate succeeds. It
does not inherit staging backend or RPC credentials. Ordinary Vercel Git
previews are not evidence of this frontend-only profile.

The preview data adapter supplies seven curated markets at a fixed timestamp,
including the market/valuation contract consumed by the current Discover and
detail views. It exposes no provider, live backend, index client, or wallet
account. Every portfolio write is rejected. Its explicit read-only portfolio
scopes permit canonical fixture detail links without configuring an API client
or relaxing the normal route identity checks.

The static preview tooling builds on GitHub and checks desktop/mobile behavior
before publication. It accepts only static assets and verifies the deployed
bytes against the build manifest. The existing public Google Fonts dependency
is retained; application API, RPC and wallet traffic is forbidden. Publication
checks the still-open PR's tested merge revision and source head and leaves the
staging alias alone. The user-approved, bounded UI integration displays a
sample-data notice and disables wallet, network, launch and transaction
controls. A direct `/launch` visit displays the notice without mounting the
live creation flow. Favorites and Holdings retain their guest views with
connection controls disabled. Preview browser evidence includes desktop and
mobile market, detail and direct-launch screenshots. The first successful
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

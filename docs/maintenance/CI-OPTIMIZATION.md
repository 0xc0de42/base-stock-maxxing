# CI optimization implementation plan

**Baseline** · 31 December 2026 · `master` at `c66b1a7`

Aim for a median of **five minutes to the release gate for presentation-only PRs** and **eight minutes for full validation**. Reduce summed runner time by 30% for comparable PR updates. These are targets. Keep `Release checks` as the stable gate and preserve validation of wallet, transaction, contract and deployment behavior.

This proposal covers CI only. Ship each change separately and update the [CI architecture guide](../architecture/CI-CD.md) with the corresponding workflow changes.

## What the measurements show

PR #41 had identical frontend and browser-test files in the [earlier run](https://github.com/investifi/base-stock-maxxing/actions/runs/52773943833) and the [later run](https://github.com/investifi/base-stock-maxxing/actions/runs/52896521891).

| Measure | Earlier | Later | Observed reduction |
| --- | ---: | ---: | ---: |
| Summed job time | 20m 13s | 15m 29s | 4m 44s (23.4%) |
| Workflow start to finish | 13m 41s | 12m 07s | 1m 34s (11.4%) |
| Time to release gate completion | 13m 11s | 11m 39s | 1m 32s |

The earlier gate failed during preview publication. The later run passed with credential-free desktop and mobile checks. Runner and cache variability contributed to the difference. Both runs executed all integration groups.

The later run proposed only `chain` and `runtime`. The other three groups and their exclusive setup took 332 seconds on the sequential integration runner. Removing those steps would have brought the gate to about **6m 07s** if all other timings held. This estimate applies to that run alone. In a replay of 20 historical updates, 19 still selected all groups because they changed broad inputs or the selector itself.

## Measurement controls

- [ ] Use the [49-second docs run](https://github.com/investifi/base-stock-maxxing/actions/runs/52914077409) as a control. Confirm the refreshed plan still schedules the gate.
- [ ] Reproduce [PR #45's failing browser check](https://github.com/investifi/base-stock-maxxing/actions/runs/52913815345/job/163817509304) before measuring performance. Hovering a List row increased image requests from seven to eight. Preserve this assertion. Integration was skipped after the failure, so exclude that run from savings estimates.
- [ ] Start with the reader replay in section 2. Keep the selector in observation mode until replay passes. Record the proposed and actual groups on a successful frontend PR and a mixed PR before changing the repository variable.

## 1. Reserve Vercel for disposable preview branches

Keep the feature PR as the only path to merge its code. When a preview is needed, create `preview/<feature>` from the feature head and open a separate PR targeting `master`. Give the preview branch a distinct empty commit over the feature head so both PRs have independent check results. Refresh it explicitly from the feature branch. Closing the preview PR never merges code.

| Event | Work to run | Merge behavior |
| --- | --- | --- |
| Ordinary feature PR | Existing selection, credential-free browser checks and required `Release checks` | Normal protection applies |
| Same-repository `preview/**` PR opened, reopened or synchronized | Only the Vercel fixture preview hook and its eligibility checks | Always blocked, even after publication succeeds |
| Preview PR closed or superseded | Remove its tagged deployment | No release or population |
| Push to `master` | Full validation and existing release decision | No preview publication |

- [ ] Replace the [label trigger](../../.github/workflows/build-preview.yml) and disable duplicate provider Git builds. Match the PR **head** explicitly. The workflow branch filter selects the base. Never let a fork obtain preview credentials or use its branch name to bypass normal validation.
- [ ] Enforce a required merge rejection for preview heads before skipping suites. Reject a shared head SHA and verify the preview commit has the feature head as its sole parent and an identical tree. Test both PRs concurrently, including retargeting. A successful preview cannot satisfy the required gate.
- [ ] The feature workflow currently uses `--check-only`. Retain a short-lived deployable artifact from its validated fixture build, keyed by feature head and tested merge revision. Require the preview merge tree to match the tested tree. Verify repository, source revision, artifact provenance and eligibility before publishing. If the feature artifact is missing or stale, report that and wait for a fresh preview request. Never execute branch code with publishing credentials. Keep fixture deployments isolated from live data and staging secrets.
- [ ] Deduplicate by PR and revision, ignore stale completions and retain [close cleanup](../../.github/workflows/close-preview.yml) and expiration. Verify that ordinary PRs and labels cause zero uploads, and each eligible request publishes at most once.
- [ ] Before the repository becomes private, confirm Vercel eligibility, GitHub branch protections, environment access and runner allowances. Measure preview publications and billed minutes separately from feature validation. If publication is unavailable, keep normal feature CI running.
- [ ] Verify `Release checks` on docs-only, mixed, fork and full PRs. Missing or cancelled selected checks must fail the gate. Keep optional publication out of the required checks.

## 2. Enable integration filtering incrementally

The [selector](../../scripts/ci/change-selection.mts) already logs proposed and actual groups. The repository variable `CI_FILTER_GROUPS` lists groups **eligible to skip** when unaffected. An unset variable keeps all groups for an integration job.

| Stage | Variable value | Evidence required before advancing |
| --- | --- | --- |
| Observe | Unset | Compare proposed and actual groups against the complete merge diff and suite imports. |
| Reader | `["reader"]` | Frontend-only runs can skip launch history. Reader, pricing and launch changes still exercise it. |
| Database | `["reader","database"]` | Schema, ingestion and replay changes retain database coverage. |
| Further groups | Add one reviewed group at a time | Demonstrate that wallet, approval, RPC, execution, journal and API changes retain all relevant tests. |

- [ ] Replay mixed changes, deletions and cross-area renames. Keep all groups for shared inputs, selector changes, unknown paths, master, weekly and full manual runs.
- [ ] Check at least one affected and one unaffected hosted PR per stage against full validation of the same revision. Inspect discrepancies before advancing. A [frontend PR](https://github.com/investifi/base-stock-maxxing/actions/runs/52908072657/job/163800440780) failed its runtime contract test on the first attempt, so keep that coverage and investigate the retry separately.
- [ ] Verify the [evidence checker](../../scripts/ci/integration-evidence.mts) and PR report agree on intentional skips. Missing, failed or cancelled selected steps must prevent release.

**Rollback** · Clear the variable on the first missed dependency, restore full validation and add a regression test before reenabling that group.

## 3. Shorten the full validation path

[PR #44](https://github.com/investifi/base-stock-maxxing/actions/runs/52898432397) spent 9m 15s in integration after waiting for other jobs. The [next master run](https://github.com/investifi/base-stock-maxxing/actions/runs/52900452096) spent 201 seconds on launch history and 106 seconds on the chain journal.

- [ ] Profile [launch fixtures](../../tests/integration/indexer-launches.test.mts) by setup, history ingestion, verification and restart. Reuse deterministic inputs where isolation permits. Preserve empty-hour, restart, reorg and complete-history cases on affected PRs.
- [ ] Trial three jobs in [Validate](../../.github/workflows/validate.yml) covering chain and runtime, database and recovery, and reader and wallet. Start independent work after selection. Retain actual build prerequisites, isolate databases and ports, and avoid installing unused tooling.
- [ ] Give each job separate evidence per run attempt. Update artifact downloads, the report, weekly prerequisites and the release gate together. Exercise each group alone, all together, cancellation and missing evidence.
- [ ] Compare both elapsed and summed job time with the single-runner baseline. Keep the split only if it shortens the critical path without wiping out compute savings. Otherwise restore the shared runner and keep filtering.

## 4. Reduce background work and cache churn

- [ ] Change the [preview sweep](../../.github/workflows/expire-previews.yml) from every five minutes to hourly if the longer cleanup window is acceptable. This reduces scheduled opportunities from 8,640 to 720 per 30 days. Keep immediate close and supersession cleanup. A three-hour preview may persist for nearly four hours plus scheduler delay.
- [ ] Test two open PRs, a reopened PR, protected aliases, untagged deployments and API errors. Restore the original cadence if expiration requirements are missed.
- [ ] Track cache bytes, eviction, hits and cold build duration daily for seven days. The audit observed 10.45 GiB across 661 entries. Verify PRs never export Docker caches and master retains separate scopes. Investigate obsolete PR caches before removing anything. Target less than 9 GiB without slowing cold builds.
- [ ] Preserve publication of the exact validated master image. Compare a clean build and a warm build before changing cache export policy again.

## 5. Skip verified documentation-only releases

- [ ] Compare the GitHub rollout marker against the deployed revision and confirm this workflow is the only staging writer. Enable `CI_SKIP_DOCS_DEPLOY=true` only after those checks pass.
- [ ] Test consecutive docs merges, a docs merge after a failed runtime push, missing history, a retry, overlapping pushes and stale markers. Only a nonempty docs-only diff from the verified ancestor may skip release. Full master validation stays enabled.
- [ ] Confirm deployment preflight checks, image upload, gate expectations and rollout all use the same decision. Clear the variable before manual staging changes or if the recorded SHA becomes unreliable.

## Verification and follow-up

Run these checks from a fresh checkout for implementation PRs, plus the affected integration suites and Docker targets. For this documentation-only change, the source layout and link check suffices after the root install.

```sh
npm run setup
npm run validate -- tooling
node --import ./scripts/register.mjs --test tests/ci/*.test.mts
actionlint
git diff --check
```

Compare 20 PR updates before and after rollout by changed area. Record sample size, median and p90 time from workflow creation to gate completion, queue delay, summed job time including retries, cancellations, preview count and deployment outcome. Separate successful gate timings from failures. Flag small samples and review any missing checks before claiming savings.

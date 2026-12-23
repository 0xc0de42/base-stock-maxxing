# Staging recovery and full demo showcase — implementation plan

Status: explicitly requested planning artifact for review. Replace it with
architecture notes (LIGHTSAIL-DEPLOYMENT.md, MANUAL-STAGING.md) once the work
lands, and close this PR.

## 1. Goal

Staging serves the full demo showcase, and every later master merge keeps it
that way without manual host edits:

| # | Done when |
|---|---|
| 1 | `https://api-stg.jitterlabs.xyz` and `https://rpc-stg.jitterlabs.xyz` answer over HTTPS; the backend is healthy |
| 2 | `https://fusion-stg.vercel.app` shows the catalog from block 66,837,943 to the pin (14,095 indexed launches today) |
| 3 | The master release's demo batch completes: 96 originals and 36 curated portfolios, all `verified` in its manifest |
| 4 | A wallet can read and trade through `rpc-stg` on chain 31337 at the pin |
| 5 | A master merge runs validate → deploy → populate green, with no host file edited by hand |
| 6 | Anvil is never restarted automatically; RSS stays flat over 24 h of indexing |

## 2. Current state (2026-12-23)

| # | Item | State |
|---|---|---|
| 1 | Anvil | Running and healthy since 02:41 UTC, 273 MiB, restart policy `no`, live-restore on, `docker.io` held |
| 2 | Backend, gateway, Caddy | Attached to Anvil's dead namespace since the OOM; both hostnames down |
| 3 | Master releases | `1d8f84f` and `3019bb0` publish the image, then fail at "Capture the running staging contract" (`STAGING_CONTAINERS_UNHEALTHY`) |
| 4 | Manual restart `recover` | First run refused (`RECOVER_CONFIGURATION_MISMATCH`, nothing changed); fixed in #10; second run in progress |
| 5 | Catalog start block | Merged (#9), versioned in `compose.stage.yaml`; not deployed yet |
| 6 | Last demo batch (`aeeee0a`, 2026-12-22) | Failed in phase `funded` with `BATCH_ORIGINALS_FAILED` after `fetch failed`; 0 of 132 launches; journal kept on the chain volume |
| 7 | Release evidence for that batch | `BATCH_OUTCOME_UNREADABLE`: `populate.log` ends with an empty line and the release reads `tail -n 1`; the outcome JSON is the line before it (verified on the host) |
| 8 | PR preview check | Flaky Google Fonts dependency removed (#11) |
| 9 | Host-only configuration | `frontend.env` (`BACKEND_URL`, `WALLET_RPC_URL`) and `compose.env` (`STAGING_API_HOST`, `STAGING_RPC_HOST`) were edited by hand on 2026-12-22 and are not in version control |

## 3. Tasks

### A. Restore staging

| # | Task | Done when |
|---|---|---|
| A1 | Run **Restart staging Anvil** with `recover` (state B: recreate caddy, backend, gateway; Anvil untouched) | Both hostnames answer; Anvil container ID and `StartedAt` unchanged |
| A2 | Re-run the latest master release | Deploy and activation pass; backend runs with `CATALOG_INDEX_FROM_BLOCK=66837943` and reports the catalog complete |
| A3 | If A1 refuses again, fix the refusal in a PR with a regression test from the live inspection; no manual host commands | A1 passes |

### B. CI/CD fixes

| # | Task | Files | Done when |
|---|---|---|---|
| B1 | Populate outcome: read the last non-empty line of `populate.log`, not `tail -n 1` | `scripts/deploy/staging-populate.mts`, `tests/integration/staging-populate.test.mts` | Regression test with a trailing empty line parses the outcome |
| B2 | Find why the batch's originals step failed with `fetch failed`: record the failing request's target class (frontend alias, wallet origin, RPC) and the error cause code in the job log and outcome, without URLs or secrets | `scripts/demo/batch/driver.ts`, `bot.cjs` source, tests | The next failure names its cause; fix the cause in the same PR once known |
| B3 | Release refusal on an unhealthy stack names the next step (`recover`) in the workflow summary | `scripts/deploy/staging-release.mts`, `deploy-lightsail.yml` | Test asserts the message for `STAGING_CONTAINERS_UNHEALTHY` |
| B4 | Version the non-secret host configuration: frontend `BACKEND_URL`, `WALLET_RPC_URL` and the Caddy hostnames move into the repository (stage Compose or a committed stage env file the release uploads); only secrets stay outside, as GitHub secrets written by workflows | `deploy/`, `scripts/deploy/staging-release.mts`, `staging-policy.mts`, docs | Release renders them from the commit; host files hold no hand-edited values |
| B5 | Base fork acceptance: keep weekly-only; re-enable on master after D-tasks are green | `validate.yml` | Unchanged until then |

### C. Manual restart

| # | Task | Done when |
|---|---|---|
| C1 | Record A1's evidence (states, IDs, timings) in MANUAL-STAGING.md as the reference run for state B | Runbook updated |
| C2 | State A (stopped Anvil) is covered by integration tests only; no deliberate stop of the live Anvil | Tests in place (done in #9) |
| C3 | Restart and release share the `fusion-staging-release` concurrency group and the host lock (already true); document that a release must wait for a running `recover` | Docs |

### D. Full demo showcase

| # | Task | Done when |
|---|---|---|
| D1 | After B1 and B2 merge, the master release's populate completes for its SHA (a rerun for the same SHA resumes the journal) | Manifest `complete`, 132 `verified` |
| D2 | Decide what happens to the failed `aeeee0a` batch: leave it as a recorded failure (proposed) or resume it once | Decision recorded |
| D3 | Staging frontend check: catalog list and detail, a batch token, a curated portfolio, wallet connect on chain 31337 | Desktop and mobile screenshots attached to the PR |
| D4 | Scripted smoke after every release: `api-stg` health, `rpc-stg` chain ID and pin block, one catalog query | Added to the release verification |
| D5 | Observe 24 h | Anvil RSS flat; no historical reads in backend logs; no restarts |

## 4. Order and approvals

1. A1 (running) → A2.
2. B1, B2, B3 in one PR; B4 in its own PR (touches release and host configuration).
3. D1 runs with the first master release after those merge; then D3–D5.
4. Approvals needed: each master merge; any manual workflow run; B4's host migration (one release run that replaces hand-edited values).

## 5. Out of scope

1. Production with full history (prebuilt SQLite index per pin).
2. Anvil memory limit and a namespace holder, unless a new failure appears.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "@fusion/catalog-contracts";
import {
  CHECKS, COMMIT_LOG_FORMAT, REPORT_MARKER, STAGING_URL, checkResults, commitAreas, latestAttempt, parseCommits,
  parseForkSummary, parseNeeds, parseSteps, parseSuites, renderReport, type ReportInputs,
} from "../../scripts/ci/report-model.mts";

const sha = "a".repeat(40);
const passedSuites = Object.fromEntries(CHECKS.filter(c => c.source.kind === "suite").map(c => [c.source.id, "passed" as const]));
const passedSteps = Object.fromEntries(CHECKS.filter(c => c.source.kind === "step").map(c => [c.source.id, "passed" as const]));
const prJobs = { changes: "passed", backend: "passed", frontend: "passed", contracts: "passed", audit: "passed", tooling: "passed",
  integration: "passed", image: "passed", infrastructure: "passed", "deployment-access": "skipped",
  "base-fork": "skipped", gate: "passed" } as const;
const pr: ReportInputs = {
  run: "pull_request", repository: "owner/repo", serverUrl: "https://github.com", runId: "42", sha,
  pullRequest: some(7),
  jobs: prJobs, steps: passedSteps, suites: passedSuites, fork: none(), changes: none(),
};

test("every check belongs to exactly one of BE, FE and SC and has a unique source", () => {
  const sources = CHECKS.map(check => `${check.source.kind}:${check.source.id}`);
  assert.equal(new Set(sources).size, sources.length);
  assert.ok(CHECKS.every(check => ["be", "fe", "sc"].includes(check.category)));
});

test("a passing PR lists every applicable check, links staging, and omits the fork suite", () => {
  const body = renderReport(pr);
  assert.ok(body.startsWith(REPORT_MARKER + "\n## ✅ Fusion CI"));
  assert.ok(!body.includes("Test preview"));
  assert.ok(body.includes(`[Staging](${STAGING_URL})`));
  assert.match(body, /PR #7 · Tested commit \[`aaaaaaa`\]/);
  assert.ok(!body.includes("Base fork acceptance (USDT"));
  assert.ok(checkResults(pr).every(result => result.status === "passed"));
});

test("a failed or missing check fails the report instead of reading as passed", () => {
  const failing = renderReport({ ...pr, suites: { ...passedSuites, "contracts:test": "failed" } });
  assert.match(failing, /^## ❌ Fusion CI/m);
  assert.match(failing, /❌ Contract unit tests \(Hardhat\)/);
  assert.match(failing, /<details open><summary><b>SC · Smart contracts<\/b>/);
  const { "frontend:build": _, ...withoutBuild } = passedSuites;
  const missing = checkResults({ ...pr, suites: withoutBuild });
  assert.equal(missing.find(result => result.label === "Frontend production build")?.status, "not-run");
});

test("checks of jobs skipped by change selection read as skipped and do not fail the report", () => {
  const { "frontend:typecheck": _, "format:check:frontend": _f, "lint:frontend": _l, "frontend:test": __, "frontend:build": ___, ...withoutFrontend } = passedSuites;
  const { "fixture-browser": _fixture, hydration: _h, "ui-faults": _u, ...withoutBrowser } = passedSteps;
  const inputs: ReportInputs = { ...pr, suites: withoutFrontend, steps: withoutBrowser,
    jobs: { ...prJobs, frontend: "skipped" } };
  const results = checkResults(inputs);
  assert.deepEqual(results.filter(result => result.status === "skipped").map(result => result.label), [
    "Frontend type check", "Frontend format check", "Frontend lint", "Frontend unit tests", "Frontend production build", "Fixture frontend (desktop and mobile)", "Browser hydration (Chromium, Firefox)",
    "UI faults stay in their section",
  ]);
  const body = renderReport(inputs);
  assert.match(body, /^## ✅ Fusion CI: 36 of 36 checks passed, 8 skipped$/m);
  assert.match(body, /⏭️ Frontend type check/);
  // A job that ran but left a suite unrecorded is still a failure, not a skip.
  const { "test:catalog": _c, ...withoutCatalog } = withoutFrontend;
  assert.match(renderReport({ ...inputs, suites: withoutCatalog }), /^## ❌ Fusion CI: 35 of 36 checks passed, 8 skipped$/m);
});

test("a selected job skipped after a failed dependency reads as not run, not as an intended skip", () => {
  const needs = parseNeeds({
    changes: { result: "success", outputs: { integration: "true", frontend: "false" } },
    contracts: { result: "failure" }, integration: { result: "skipped" }, frontend: { result: "skipped" },
  });
  assert.equal(needs.kind, "ok");
  if (needs.kind !== "ok") return;
  assert.deepEqual(needs.value.jobs, { changes: "passed", contracts: "failed", integration: "not-run", frontend: "skipped" });
  const { "test:index-chain": _, ...withoutIndex } = passedSuites;
  const results = checkResults({ ...pr, suites: withoutIndex, jobs: { ...prJobs, integration: "not-run" } });
  assert.equal(results.find(result => result.label === "Index journal on a local chain")?.status, "not-run");
});

test("a failed audit blocks the report and an audit skipped despite selection counts as missing", () => {
  const failed = renderReport({ ...pr, jobs: { ...prJobs, audit: "failed" } });
  assert.match(failed, /^## ❌ Fusion CI/m);
  assert.match(failed, /❌ Slither and Foundry audit/);
  const needs = parseNeeds({ changes: { result: "success", outputs: { contracts: "true" } }, audit: { result: "skipped" } });
  assert.equal(needs.kind, "ok");
  if (needs.kind === "ok") assert.equal(needs.value.jobs.audit, "not-run");
});

test("vendor access is reported only for master merges", () => {
  const labels = (run: ReportInputs["run"]) => checkResults({ ...pr, run }).map(result => result.label);
  assert.ok(labels("master").includes("Base archive access"));
  for (const run of ["pull_request", "weekly", "manual"] as const) assert.ok(!labels(run).includes("Base archive access"));
});

test("weekly runs report the fork suite with check detail and no preview; master runs omit it", () => {
  const fork = parseForkSummary({
    status: "failed", failure: { phase: "vault-smoke", code: "COMMAND_FAILED" },
    checks: { archive: { status: "passed" }, usdt: { status: "passed" }, smoke: { status: "failed" } },
  });
  assert.equal(fork.kind, "ok");
  if (fork.kind !== "ok") return;
  assert.deepEqual([fork.value.passed, fork.value.failed, fork.value.notRun],
    [["archive", "usdt"], ["smoke"], []]);
  const body = renderReport({ ...pr, run: "weekly", pullRequest: none(),
    jobs: { ...prJobs, "base-fork": "failed" }, fork: some(fork.value),
    changes: some({ since: "2026-12-15", until: "2026-12-22", commits: [] }) });
  const master = renderReport({ ...pr, run: "master", pullRequest: none() });
  assert.ok(!master.includes("Base fork acceptance (USDT"));
  assert.match(body, /❌ Base fork acceptance \(USDT router and vault smoke\) · 2\/3 checks passed · failed: smoke · stopped at `vault-smoke` \(COMMAND_FAILED\)/);
  assert.ok(!body.includes("Test preview") && !body.includes("Fixture preview"));
});

test("workflow inputs are validated at runtime", () => {
  assert.deepEqual(parseNeeds({ image: { result: "failure" } }), { kind: "ok", value: { jobs: { image: "failed" }, groups: "" } });
  assert.equal(parseNeeds({ image: { result: "maybe" } }).kind, "error");
  assert.deepEqual(parseSteps({ hydration: { outcome: "cancelled", conclusion: "cancelled", outputs: {} } }),
    { kind: "ok", value: { hydration: "cancelled" } });
  assert.deepEqual(parseSuites('{"id":"a","status":"passed"}\n{"id":"b","status":"failed"}\n'),
    { kind: "ok", value: { a: "passed", b: "failed" } });
  assert.equal(parseSuites("{oops").kind, "error");
  assert.equal(parseSuites('{"id":"a","status":"green"}').kind, "error");
  assert.equal(parseForkSummary({ status: "failed" }).kind, "error");
});

test("weekly reports summarize master commits by area without HTML or mentions from commit text", () => {
  const log = COMMIT_LOG_FORMAT.replace("%H", "b".repeat(40)).replace("%an", "dev <x>").replace("%s", "fix @someone | <b>")
    + "\n\nbackend/src/a.ts\nfrontend/x.tsx\n" + COMMIT_LOG_FORMAT.replace("%H", "c".repeat(40)).replace("%an", "ops")
    .replace("%s", "docs") + "\n\ndocs/a.md\n";
  const commits = parseCommits(log);
  assert.equal(commits.kind, "ok");
  if (commits.kind !== "ok") return;
  assert.deepEqual(commits.value.map(commit => commit.files), [["backend/src/a.ts", "frontend/x.tsx"], ["docs/a.md"]]);
  const body = renderReport({ ...pr, run: "weekly", pullRequest: none(),
    jobs: { ...prJobs, "base-fork": "passed" },
    changes: some({ since: "2026-12-15", until: "2026-12-22", commits: commits.value }) });
  assert.match(body, /^## ✅ Fusion weekly report/m);
  assert.match(body, /2 commits by 2 authors\./);
  assert.match(body, /\| 1 \| 1 \| 0 \| 1 \|/);
  assert.ok(body.includes("fix @​someone \\| \\<b\\> · dev \\<x\\> · BE, FE"));
  assert.equal(parseCommits("\u001enot-a-sha\u001fa\u001fb").kind, "error");
});

test("commit areas and artifact attempts", () => {
  assert.deepEqual(commitAreas(["packages/x", "contracts/y", ".github/z"]), ["be", "sc", "other"]);
  assert.deepEqual(latestAttempt(["validation-backend-1", "validation-backend-3", "validation-backend-x", "validation-frontend-9"],
    "validation-backend"), some("validation-backend-3"));
  assert.deepEqual(latestAttempt([], "validation-backend"), none());
});

test("report reads the newest compact retry evidence with no diagnostic files", t => {
  const root = mkdtempSync(join(tmpdir(), "fusion-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const event = join(root, "event.json");
  const summary = join(root, "summary.md");
  writeFileSync(event, "{}");
  for (const [attempt, status] of [[1, "failed"], [2, "passed"]] as const) {
    const dir = join(root, "validation", "backend", "validation-backend-" + attempt);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "steps.json"), "{}");
    writeFileSync(join(dir, "suites.jsonl"), JSON.stringify({ id: "typecheck:backend", status }));
  }
  const env = {
    ...process.env, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REPOSITORY: "owner/repo",
    GITHUB_SERVER_URL: "https://github.com", GITHUB_API_URL: "https://example.invalid", GITHUB_TOKEN: "unused",
    GITHUB_SHA: sha, GITHUB_RUN_ID: "42", GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: summary,
    REPORT_ARTIFACTS: root, REPORT_NEEDS: JSON.stringify({ backend: { result: "success" } }),
  };
  const run = () => spawnSync(process.execPath, ["--import", "./scripts/register.mjs", "scripts/ci/report.mts"],
    { env, encoding: "utf8" });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(summary, "utf8"), /✅ Backend type check/);
  rmSync(join(root, "validation", "backend", "validation-backend-2", "steps.json"));
  const incomplete = run();
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /REPORT_VALIDATION_EVIDENCE_MISSING/);
});

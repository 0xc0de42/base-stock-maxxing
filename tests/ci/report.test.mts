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
const prJobs = { validate: "passed", image: "passed", infrastructure: "passed", "deployment-access": "passed",
  preview: "passed", "base-fork": "skipped", gate: "passed" } as const;
const pr: ReportInputs = {
  run: "pull_request", repository: "owner/repo", serverUrl: "https://github.com", runId: "42", sha,
  pullRequest: some(7), previewUrl: some("https://fusion-abc.vercel.app"),
  jobs: prJobs, steps: passedSteps, suites: passedSuites, fork: none(), changes: none(),
};

test("every check belongs to exactly one of BE, FE and SC and has a unique source", () => {
  const sources = CHECKS.map(check => `${check.source.kind}:${check.source.id}`);
  assert.equal(new Set(sources).size, sources.length);
  assert.ok(CHECKS.every(check => ["be", "fe", "sc"].includes(check.category)));
});

test("a passing PR lists every applicable check, links the preview and staging, and omits the fork suite", () => {
  const body = renderReport(pr);
  assert.ok(body.startsWith(REPORT_MARKER + "\n## ✅ Fusion CI"));
  assert.match(body, /\[Test preview\]\(https:\/\/fusion-abc\.vercel\.app\)/);
  assert.ok(body.includes(`[fusion-stg](${STAGING_URL})`));
  assert.match(body, /PR #7 · Tested commit \[`aaaaaaa`\]/);
  assert.ok(!body.includes("Base fork acceptance (33"));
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

test("weekly runs report the fork suite with scenario detail and no preview; master runs omit it", () => {
  const fork = parseForkSummary({
    status: "failed", failure: { phase: "native-cases", code: "COMMAND_FAILED" },
    cases: { W1: { status: "failed" }, T1: { status: "passed" }, I1: { status: "pending" } },
    checks: { usdt: { status: "passed" } },
  });
  assert.equal(fork.kind, "ok");
  if (fork.kind !== "ok") return;
  assert.deepEqual([fork.value.passed, fork.value.failed, fork.value.notRun, fork.value.v6], [["T1"], ["W1"], ["I1"], "not-run"]);
  const body = renderReport({ ...pr, run: "weekly", pullRequest: none(), previewUrl: none(),
    jobs: { ...prJobs, preview: "skipped", "base-fork": "failed" }, fork: some(fork.value),
    changes: some({ since: "2026-12-15", until: "2026-12-22", commits: [] }) });
  const master = renderReport({ ...pr, run: "master", pullRequest: none(), previewUrl: none(),
    jobs: { ...prJobs, preview: "skipped" } });
  assert.ok(!master.includes("Base fork acceptance (33"));
  assert.match(body, /❌ Base fork acceptance \(33 scenarios and V6\) · 1\/3 scenarios passed · failed: W1 · 1 not run · V6 not run · stopped at `native-cases` \(COMMAND_FAILED\)/);
  assert.ok(!body.includes("Test preview") && !body.includes("Fixture preview"));
});

test("workflow inputs are validated at runtime", () => {
  const needs = parseNeeds({ preview: { result: "success", outputs: { preview_url: "https://x.vercel.app" } }, image: { result: "failure" } });
  assert.deepEqual(needs, { kind: "ok", value: { jobs: { preview: "passed", image: "failed" }, previewUrl: some("https://x.vercel.app") } });
  for (const url of ["http://x.vercel.app", "https://evil.example", "https://user:pw@x.vercel.app", "not a url"]) {
    const parsed = parseNeeds({ preview: { result: "success", outputs: { preview_url: url } } });
    assert.deepEqual(parsed.kind === "ok" ? parsed.value.previewUrl : "error", none());
  }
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
  const body = renderReport({ ...pr, run: "weekly", pullRequest: none(), previewUrl: none(),
    jobs: { ...prJobs, preview: "skipped", "base-fork": "passed" },
    changes: some({ since: "2026-12-15", until: "2026-12-22", commits: commits.value }) });
  assert.match(body, /^## ✅ Fusion weekly report/m);
  assert.match(body, /2 commits by 2 authors\./);
  assert.match(body, /\| 1 \| 1 \| 0 \| 1 \|/);
  assert.ok(body.includes("fix @​someone \\| \\<b\\> · dev \\<x\\> · BE, FE"));
  assert.equal(parseCommits("\u001enot-a-sha\u001fa\u001fb").kind, "error");
});

test("commit areas and artifact attempts", () => {
  assert.deepEqual(commitAreas(["packages/x", "contracts/y", ".github/z"]), ["be", "sc", "other"]);
  assert.deepEqual(latestAttempt(["validation-results-1", "validation-results-3", "validation-results-x", "base-fork-evidence-9"],
    "validation-results"), some("validation-results-3"));
  assert.deepEqual(latestAttempt([], "validation-results"), none());
});

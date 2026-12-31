/** Pure model of the CI report: which checks belong to BE, FE and SC, and how a run is rendered. */
import { z } from "zod";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";

export const REPORT_MARKER = "<!-- fusion-ci-report -->";
export const STAGING_URL = "https://fusion-stg.vercel.app";

export type Category = "be" | "fe" | "sc";
export type RunKind = "pull_request" | "master" | "weekly" | "manual";
export type CheckStatus = "passed" | "failed" | "cancelled" | "skipped" | "not-run";
export interface ReportError { code: string }

/** suite: a scripts/run.cts suite id. step: a step id in its validation job. job: a validate.yml job id. */
type Source = { kind: "suite" | "step" | "job"; id: string };
/** job: the validate.yml job that produces the check; its skip by change selection marks the check skipped. */
interface CheckDefinition { category: Category; label: string; source: Source; job: string; runs: readonly RunKind[] }

const always: readonly RunKind[] = ["pull_request", "master", "weekly", "manual"];
const prOnly: readonly RunKind[] = ["pull_request"];
const masterOnly: readonly RunKind[] = ["master"];
const weeklyOnly: readonly RunKind[] = ["weekly"];
const suite = (category: Category, job: string, id: string, label: string): CheckDefinition =>
  ({ category, label, source: { kind: "suite", id }, job, runs: always });
const step = (category: Category, job: string, id: string, label: string): CheckDefinition =>
  ({ category, label, source: { kind: "step", id }, job, runs: always });
const job = (category: Category, id: string, label: string, runs = always): CheckDefinition =>
  ({ category, label, source: { kind: "job", id }, job: id, runs });

/** Display order. Keep in step with scripts/run.cts suites and groups and the validate.yml step and job ids. */
export const CHECKS: readonly CheckDefinition[] = [
  suite("be", "backend", "typecheck:backend", "Backend type check"),
  suite("be", "backend", "format:check:backend", "Backend format check"),
  suite("be", "backend", "lint:backend", "Backend lint"),
  suite("be", "backend", "typecheck:catalog", "Catalog contracts type check"),
  suite("be", "backend", "test:catalog", "Catalog unit tests"),
  suite("be", "backend", "build:indexer", "Ponder code generation and type check"),
  suite("be", "backend", "build:reader", "Private chain reader build"),
  suite("be", "backend", "format:check:indexer", "Indexer format check"),
  suite("be", "backend", "lint:indexer", "Indexer lint"),
  suite("be", "backend", "test:indexer", "Indexer unit tests"),
  suite("be", "backend", "test:baseline", "Migration baseline contracts"),
  step("be", "integration", "indexer-database", "PostgreSQL role and publication contracts"),
  step("be", "integration", "indexer-recovery", "V5 creation, consumer recovery and canonical replacement"),
  step("be", "integration", "indexer-replay", "Rebuild local history after pruning and restart"),
  step("be", "integration", "indexer-reader", "Independent chain verification and pinned reads"),
  step("be", "integration", "indexer-wallet", "Restricted wallet on an isolated fork"),
  step("be", "integration", "indexer-launches", "Bounded Base launches and cached restart"),
  step("be", "integration", "indexer-registration", "Executor registrations across fork restarts"),
  suite("be", "tooling", "typecheck:tools", "Tooling type check"),
  suite("be", "tooling", "test:tooling", "Demo and tooling unit tests"),
  suite("be", "backend", "build:backend", "Backend build"),
  suite("be", "backend", "build:migrator", "Database installer build"),
  suite("be", "tooling", "repo:check", "Repository layout check"),
  step("be", "tooling", "deployment-tooling", "Deployment tooling regressions"),
  step("be", "integration", "split-runtime", "Direct Fusion API and frontend contracts"),
  step("be", "integration", "fork-startup", "Fork startup contracts"),
  step("be", "integration", "release-recovery", "Release failure and recovery contracts"),
  job("be", "image", "Linux deployment image"),
  job("be", "infrastructure", "Terraform validation"),
  job("be", "deployment-access", "Vercel and Base archive access", masterOnly),
  suite("fe", "frontend", "frontend:typecheck", "Frontend type check"),
  suite("fe", "frontend", "format:check:frontend", "Frontend format check"),
  suite("fe", "frontend", "lint:frontend", "Frontend lint"),
  suite("fe", "frontend", "frontend:test", "Frontend unit tests"),
  suite("fe", "frontend", "frontend:build", "Frontend production build"),
  step("fe", "frontend", "hydration", "Browser hydration (Chromium, Firefox)"),
  step("fe", "frontend", "ui-faults", "UI faults stay in their section"),
  job("fe", "preview", "Fixture preview (desktop and mobile)", prOnly),
  suite("sc", "contracts", "contracts:check:abi", "Committed contract artifacts match the build"),
  suite("sc", "contracts", "contracts:export", "Contract compile and ABI export"),
  suite("sc", "contracts", "contracts:test", "Contract unit tests (Hardhat)"),
  suite("sc", "contracts", "contracts:check:size", "Contract bytecode size"),
  job("sc", "audit", "Slither and Foundry audit"),
  suite("sc", "integration", "test:index-chain", "Index journal on a local chain"),
  job("sc", "base-fork", "Base fork acceptance (USDT router and vault smoke)", weeklyOnly),
];

/** validate.yml jobs that upload validation-<job>-<attempt> evidence (suites.jsonl and steps.json). */
export const VALIDATION_JOBS = ["backend", "contracts", "frontend", "tooling", "integration"] as const;
export type ValidationJob = (typeof VALIDATION_JOBS)[number];

const CATEGORY_TITLES: Record<Category, string> = { be: "BE · Backend", fe: "FE · Frontend", sc: "SC · Smart contracts" };
const ICONS: Record<CheckStatus, string> = { passed: "✅", failed: "❌", cancelled: "⛔", skipped: "⏭️", "not-run": "⚪" };

export interface ForkEvidence {
  status: "passed" | "failed";
  passed: readonly string[];
  failed: readonly string[];
  notRun: readonly string[];
  failure: Option<{ phase: string; code: string }>;
}

export interface Commit { sha: string; author: string; subject: string; files: readonly string[] }
export interface WeeklyChanges { since: string; until: string; commits: readonly Commit[] }

export interface ReportInputs {
  run: RunKind;
  repository: string;
  serverUrl: string;
  runId: string;
  sha: string;
  pullRequest: Option<number>;
  previewUrl: Option<string>;
  jobs: Readonly<Record<string, CheckStatus>>;
  steps: Readonly<Record<string, CheckStatus>>;
  suites: Readonly<Record<string, CheckStatus>>;
  fork: Option<ForkEvidence>;
  /** Weekly reports only: master commits in the reported window. */
  changes: Option<WeeklyChanges>;
}

export interface CheckResult { category: Category; label: string; status: CheckStatus; detail: Option<string> }

const actionsResult = z.enum(["success", "failure", "cancelled", "skipped"]);
function fromActions(value: z.infer<typeof actionsResult>): CheckStatus {
  switch (value) {
    case "success": return "passed";
    case "failure": return "failed";
    case "cancelled": return "cancelled";
    case "skipped": return "skipped";
  }
}

/**
 * The workflow's toJSON(needs). Outputs are kept for the preview URL and the changes job's selection:
 * a job that was selected but skipped (after a failed prerequisite) did not run, so it reads as not run.
 */
export function parseNeeds(value: unknown): Result<{ jobs: Record<string, CheckStatus>; previewUrl: Option<string> }, ReportError> {
  const parsed = z.record(z.string(), z.object({ result: actionsResult, outputs: z.record(z.string(), z.string()).optional() }))
    .safeParse(value);
  if (!parsed.success) return err({ code: "REPORT_NEEDS_INVALID" });
  const selection = parsed.data.changes?.outputs ?? {};
  const jobs = Object.fromEntries(Object.entries(parsed.data).map(([id, need]) => {
    const status = fromActions(need.result);
    return [id, status === "skipped" && selection[id === "audit" ? "contracts" : id] === "true" ? "not-run" : status];
  }));
  const url = parsed.data.preview?.outputs?.preview_url;
  return ok({ jobs, previewUrl: url && previewUrlAllowed(url) ? some(url) : none() });
}

/** Only an HTTPS Vercel deployment URL is linked. */
export function previewUrlAllowed(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.endsWith(".vercel.app") && !url.username && !url.password;
  } catch { return false; }
}

/** A validation job's toJSON(steps), recorded by its last step. Steps without an id are absent. */
export function parseSteps(value: unknown): Result<Record<string, CheckStatus>, ReportError> {
  const parsed = z.record(z.string(), z.object({ outcome: actionsResult })).safeParse(value);
  if (!parsed.success) return err({ code: "REPORT_STEPS_INVALID" });
  return ok(Object.fromEntries(Object.entries(parsed.data).map(([id, s]) => [id, fromActions(s.outcome)])));
}

/** JSON lines written by scripts/run.cts when FUSION_SUITE_REPORT is set. */
export function parseSuites(text: string): Result<Record<string, CheckStatus>, ReportError> {
  const line = z.object({ id: z.string().min(1), status: z.enum(["passed", "failed"]) });
  const suites: Record<string, CheckStatus> = {};
  for (const raw of text.split("\n").filter(entry => entry.trim())) {
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return err({ code: "REPORT_SUITES_INVALID" }); }
    const parsed = line.safeParse(value);
    if (!parsed.success) return err({ code: "REPORT_SUITES_INVALID" });
    suites[parsed.data.id] = parsed.data.status;
  }
  return ok(suites);
}

const evidenceStatus = z.enum(["passed", "failed", "blocked", "pending", "verified", "unavailable"]);
const FORK_CHECKS = ["archive", "usdt", "smoke"] as const;
/** test-results/base-fork-evidence/summary.json from scripts/ci/base-fork.mts. */
export function parseForkSummary(value: unknown): Result<ForkEvidence, ReportError> {
  const parsed = z.object({
    status: z.enum(["passed", "failed"]),
    checks: z.record(z.string(), z.object({ status: evidenceStatus })),
    failure: z.object({ phase: z.string(), code: z.string() }).optional(),
  }).safeParse(value);
  if (!parsed.success) return err({ code: "REPORT_FORK_SUMMARY_INVALID" });
  const { status, checks, failure } = parsed.data;
  const passed = FORK_CHECKS.filter(id => checks[id]?.status === "passed" || checks[id]?.status === "verified");
  const notRun = FORK_CHECKS.filter(id => !checks[id] || checks[id].status === "pending");
  return ok({
    status, passed, notRun,
    failed: FORK_CHECKS.filter(id => !passed.includes(id) && !notRun.includes(id)),
    failure: failure ? some(failure) : none(),
  });
}

const FIELD = "\u001f", RECORD = "\u001e";
/** The git log format the weekly report reads; parseCommits expects exactly this. */
export const COMMIT_LOG_FORMAT = `${RECORD}%H${FIELD}%an${FIELD}%s`;
export function parseCommits(text: string): Result<Commit[], ReportError> {
  const commits: Commit[] = [];
  for (const entry of text.split(RECORD).filter(part => part.trim())) {
    const [header, ...files] = entry.split("\n");
    const [sha, author, subject] = header.split(FIELD);
    if (!/^[0-9a-f]{40}$/.test(sha ?? "") || author === undefined || subject === undefined)
      return err({ code: "REPORT_COMMITS_INVALID" });
    commits.push({ sha, author, subject, files: files.map(file => file.trim()).filter(Boolean) });
  }
  return ok(commits);
}

/** Areas touched by a commit; paths outside BE, FE and SC count as "other" (CI, docs, infra, tests). */
export function commitAreas(files: readonly string[]): readonly (Category | "other")[] {
  const areas = new Set<Category | "other">();
  for (const file of files) {
    if (file.startsWith("backend/") || file.startsWith("packages/")) areas.add("be");
    else if (file.startsWith("frontend/")) areas.add("fe");
    else if (file.startsWith("contracts/")) areas.add("sc");
    else areas.add("other");
  }
  return (["be", "fe", "sc", "other"] as const).filter(area => areas.has(area));
}

function forkDetail(fork: ForkEvidence): string {
  const parts = [`${fork.passed.length}/${FORK_CHECKS.length} checks passed`];
  if (fork.failed.length) parts.push(`failed: ${fork.failed.join(", ")}`);
  if (fork.notRun.length) parts.push(`${fork.notRun.length} not run`);
  if (fork.failure.kind === "some") parts.push(`stopped at \`${fork.failure.value.phase}\` (${fork.failure.value.code})`);
  return parts.join(" · ");
}

export function checkResults(inputs: ReportInputs): CheckResult[] {
  return CHECKS.filter(check => check.runs.includes(inputs.run)).map(check => {
    const recorded = check.source.kind === "suite" ? inputs.suites[check.source.id]
      : check.source.kind === "step" ? inputs.steps[check.source.id] : inputs.jobs[check.source.id];
    const detail = check.source.kind === "job" && check.source.id === "base-fork" && inputs.fork.kind === "some"
      ? some(forkDetail(inputs.fork.value)) : none<string>();
    // A suite or step of a job that change selection skipped, or that was cancelled, did not run for that reason.
    const owner = inputs.jobs[check.job];
    const unrecorded: CheckStatus = owner === "skipped" || owner === "cancelled" ? owner : "not-run";
    return { category: check.category, label: check.label, status: recorded ?? unrecorded, detail };
  });
}

/** Commit subjects and names are untrusted text: no HTML, no table breaks and no @mentions. */
function inline(text: string): string {
  return text.replace(/[<>|`\\]/g, character => "\\" + character).replace(/@/g, "@​");
}

/** Skipped checks were not selected for the run's changes; the release gate verifies that each skip was intended. */
function runTitle(inputs: ReportInputs, results: readonly CheckResult[]): string {
  const count = (status: CheckStatus) => results.filter(result => result.status === status).length;
  const passed = count("passed"), skipped = count("skipped"), ran = results.length - skipped;
  const icon = passed === ran ? "✅" : "❌";
  const what = inputs.run === "weekly" ? "Fusion weekly report" : "Fusion CI";
  return `## ${icon} ${what}: ${passed} of ${ran} checks passed${skipped ? `, ${skipped} skipped` : ""}`;
}

export function renderReport(inputs: ReportInputs): string {
  const results = checkResults(inputs);
  const run = `${inputs.serverUrl}/${inputs.repository}/actions/runs/${inputs.runId}`;
  const commit = `${inputs.serverUrl}/${inputs.repository}/commit/${inputs.sha}`;
  const context = inputs.pullRequest.kind === "some" ? `PR #${inputs.pullRequest.value} · ` : "";
  const links = [
    ...(inputs.previewUrl.kind === "some" ? [`[Test preview](${inputs.previewUrl.value}) (fixture data, wallet disabled, expires after 3 hours or when replaced)`] : []),
    `[fusion-stg](${STAGING_URL}) (staging, runs the latest master release)`,
  ];
  const lines = [
    REPORT_MARKER,
    runTitle(inputs, results),
    "",
    `${context}Tested commit [\`${inputs.sha.slice(0, 7)}\`](${commit}) · [Workflow run](${run})`,
    "",
    `**Links:** ${links.join(" · ")}`,
    "",
    "| Area | Passed | Failed | Not run |",
    "| --- | --- | --- | --- |",
  ];
  const categories: readonly Category[] = ["be", "fe", "sc"];
  for (const category of categories) {
    const own = results.filter(result => result.category === category);
    const count = (match: (status: CheckStatus) => boolean) => own.filter(result => match(result.status)).length;
    lines.push(`| ${CATEGORY_TITLES[category]} | ${count(s => s === "passed")} | ${count(s => s === "failed" || s === "cancelled")} | ${count(s => s === "skipped" || s === "not-run")} |`);
  }
  for (const category of categories) {
    const own = results.filter(result => result.category === category);
    const ownPassed = own.filter(result => result.status === "passed").length;
    const ownRan = own.filter(result => result.status !== "skipped").length;
    lines.push("", `<details${ownPassed === ownRan ? "" : " open"}><summary><b>${CATEGORY_TITLES[category]}</b> · ${ownPassed}/${ownRan} passed</summary>`, "");
    for (const result of own)
      lines.push(`- ${ICONS[result.status]} ${result.label}${result.detail.kind === "some" ? ` · ${result.detail.value}` : ""}`);
    lines.push("", "</details>");
  }
  if (inputs.run === "pull_request")
    lines.push("", "_Base fork acceptance runs only in the weekly report._");
  if (inputs.changes.kind === "some") lines.push("", ...renderChanges(inputs, inputs.changes.value));
  return lines.join("\n") + "\n";
}

const MAX_LISTED_COMMITS = 100;
function renderChanges(inputs: ReportInputs, changes: WeeklyChanges): string[] {
  const { commits } = changes;
  const authors = new Set(commits.map(commit => commit.author));
  const lines = [`### Changes on master, ${changes.since} to ${changes.until}`, ""];
  if (!commits.length) return [...lines, "No commits in this window."];
  const tagged = commits.map(commit => ({ commit, areas: commitAreas(commit.files) }));
  const touching = (area: Category | "other") => tagged.filter(entry => entry.areas.includes(area)).length;
  lines.push(`${commits.length} commit${commits.length === 1 ? "" : "s"} by ${authors.size} author${authors.size === 1 ? "" : "s"}.`, "",
    "| BE | FE | SC | Other |", "| --- | --- | --- | --- |",
    `| ${touching("be")} | ${touching("fe")} | ${touching("sc")} | ${touching("other")} |`, "");
  for (const { commit, areas } of tagged.slice(0, MAX_LISTED_COMMITS)) {
    const link = `${inputs.serverUrl}/${inputs.repository}/commit/${commit.sha}`;
    const labels = areas.map(area => area.toUpperCase()).join(", ");
    lines.push(`- [\`${commit.sha.slice(0, 7)}\`](${link}) ${inline(commit.subject)} · ${inline(commit.author)}${labels ? ` · ${labels}` : ""}`);
  }
  if (commits.length > MAX_LISTED_COMMITS) lines.push(`- …and ${commits.length - MAX_LISTED_COMMITS} more`);
  return lines;
}

/** Pick the artifact of the newest run attempt from names such as validation-backend-2. */
export function latestAttempt(names: readonly string[], prefix: string): Option<string> {
  const pattern = new RegExp(`^${prefix}-([1-9]\\d*)$`);
  const attempts = names.flatMap(name => {
    const match = pattern.exec(name);
    return match ? [{ name, attempt: Number(match[1]) }] : [];
  });
  if (!attempts.length) return none();
  return some(attempts.reduce((best, entry) => entry.attempt > best.attempt ? entry : best).name);
}

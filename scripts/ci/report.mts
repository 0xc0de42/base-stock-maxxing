/** GitHub adapter for the CI report: reads run artifacts, renders the report and posts it. */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { integrationEvidence } from "./integration-evidence.mjs";
import { z } from "zod";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import {
  COMMIT_LOG_FORMAT, REPORT_MARKER, latestAttempt, parseCommits, parseForkSummary, parseNeeds, parseSteps, parseSuites,
  renderReport, VALIDATION_JOBS, type CheckStatus, type ForkEvidence, type ReportError, type RunKind, type ValidationJob,
  type WeeklyChanges,
} from "./report-model.mts";

const environment = z.object({
  GITHUB_REPOSITORY: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  GITHUB_SERVER_URL: z.string().url(),
  GITHUB_API_URL: z.string().url(),
  GITHUB_RUN_ID: z.string().regex(/^[1-9]\d*$/),
  GITHUB_SHA: z.string().regex(/^[0-9a-f]{40}$/),
  GITHUB_EVENT_NAME: z.enum(["pull_request", "push", "schedule", "workflow_dispatch"]),
  GITHUB_EVENT_PATH: z.string().min(1),
  GITHUB_STEP_SUMMARY: z.string().min(1),
  GITHUB_TOKEN: z.string().min(1),
  REPORT_NEEDS: z.string().min(1),
  REPORT_ARTIFACTS: z.string().min(1),
});
type Environment = z.infer<typeof environment>;

async function attempt<T>(code: string, action: () => Promise<T>): Promise<Result<T, ReportError>> {
  try { return ok(await action()); } catch { return err({ code }); }
}

function runKind(event: Environment["GITHUB_EVENT_NAME"], payload: unknown): RunKind {
  switch (event) {
    case "pull_request": return "pull_request";
    case "push": return "master";
    case "schedule": return "weekly";
    case "workflow_dispatch": {
      const inputs = z.object({ inputs: z.object({ weekly_report: z.union([z.boolean(), z.string()]) }) }).safeParse(payload);
      return inputs.success && String(inputs.data.inputs.weekly_report) === "true" ? "weekly" : "manual";
    }
  }
}

/**
 * A file from one downloaded artifact family. download-artifact extracts a single matching
 * artifact directly into its path, and several (after re-runs) into one directory per name;
 * the newest attempt wins. A missing directory means nothing was downloaded.
 */
async function artifactFile(directory: string, prefix: string, file: string): Promise<Result<Option<string>, ReportError>> {
  if (!existsSync(directory)) return ok(none());
  const names = await attempt("REPORT_ARTIFACTS_UNREADABLE", () => readdir(directory));
  if (names.kind === "error") return names;
  const chosen = latestAttempt(names.value, prefix);
  const root = chosen.kind === "some" ? join(directory, chosen.value) : directory;
  const entries = await attempt("REPORT_ARTIFACTS_UNREADABLE", () => readdir(root, { recursive: true }));
  if (entries.kind === "error") return entries;
  const match = entries.value.find(entry => basename(entry) === file);
  if (!match) return ok(none());
  const text = await attempt("REPORT_ARTIFACTS_UNREADABLE", () => readFile(join(root, match), "utf8"));
  return text.kind === "error" ? text : ok(some(text.value));
}

function json(text: string): Result<unknown, ReportError> {
  try { return ok(JSON.parse(text)); } catch { return err({ code: "REPORT_JSON_INVALID" }); }
}

/** Evidence of one validation job, downloaded into validation/<job>. */
async function readJobEvidence(root: string, job: ValidationJob, ran: boolean) {
  const directory = join(root, "validation", job);
  const prefix = `validation-${job}`;
  const steps = await artifactFile(directory, prefix, "steps.json");
  if (steps.kind === "error") return steps;
  const suites = await artifactFile(directory, prefix, "suites.jsonl");
  if (suites.kind === "error") return suites;
  // A validation job that ran always records its steps; their absence is a report defect, not "not run".
  if (ran && steps.value.kind === "none") return err({ code: "REPORT_VALIDATION_EVIDENCE_MISSING" });
  const parsedSteps = steps.value.kind === "some"
    ? (() => { const value = json(steps.value.value); return value.kind === "error" ? value : parseSteps(value.value); })()
    : ok({});
  if (parsedSteps.kind === "error") return parsedSteps;
  const parsedSuites = suites.value.kind === "some" ? parseSuites(suites.value.value) : ok({});
  if (parsedSuites.kind === "error") return parsedSuites;
  return ok({ steps: parsedSteps.value, suites: parsedSuites.value });
}

/** Step and suite ids are unique across validation jobs, so their evidence merges without collisions. */
async function readValidation(root: string, jobs: Readonly<Record<string, CheckStatus>>, groups: string):
  Promise<Result<{ steps: Record<string, CheckStatus>; suites: Record<string, CheckStatus> }, ReportError>> {
  const steps: Record<string, CheckStatus> = {}, suites: Record<string, CheckStatus> = {};
  for (const job of VALIDATION_JOBS) {
    const evidence = await readJobEvidence(root, job, jobs[job] === "passed" || jobs[job] === "failed");
    if (evidence.kind === "error") return evidence;
    if (job === "integration" && (jobs[job] === "passed" || jobs[job] === "failed")) {
      const checked = integrationEvidence(groups, evidence.value.steps, evidence.value.suites);
      if (checked.kind === "error") return checked;
      Object.assign(steps, checked.value.steps);
      Object.assign(suites, checked.value.suites);
      continue;
    }
    Object.assign(steps, evidence.value.steps);
    Object.assign(suites, evidence.value.suites);
  }
  return ok({ steps, suites });
}

async function readFork(root: string): Promise<Result<Option<ForkEvidence>, ReportError>> {
  const summary = await artifactFile(join(root, "fork"), "base-fork-evidence", "summary.json");
  if (summary.kind === "error" || summary.value.kind === "none") return summary.kind === "error" ? summary : ok(none());
  const value = json(summary.value.value);
  if (value.kind === "error") return value;
  const fork = parseForkSummary(value.value);
  return fork.kind === "error" ? fork : ok(some(fork.value));
}

const day = (date: Date) => date.toISOString().slice(0, 10);
function weeklyChanges(now: Date): Result<WeeklyChanges, ReportError> {
  const since = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
  let text: string;
  try {
    text = execFileSync("git", ["log", "--no-merges", `--since=${since.toISOString()}`, `--format=${COMMIT_LOG_FORMAT}`,
      "--name-only", "HEAD"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  } catch { return err({ code: "REPORT_GIT_LOG_FAILED" }); }
  const commits = parseCommits(text);
  return commits.kind === "error" ? commits : ok({ since: day(since), until: day(now), commits: commits.value });
}

async function github(env: Environment, method: "GET" | "POST" | "PATCH", path: string, body?: unknown):
  Promise<Result<unknown, ReportError>> {
  const response = await attempt("REPORT_GITHUB_UNREACHABLE", () => fetch(new URL(path, env.GITHUB_API_URL + "/"), {
    method, redirect: "error", signal: AbortSignal.timeout(30000),
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }));
  if (response.kind === "error") return response;
  if (!response.value.ok) return err({ code: `REPORT_GITHUB_HTTP_${response.value.status}` });
  return attempt("REPORT_GITHUB_RESPONSE_INVALID", () => response.value.json());
}

/** One report comment per PR, updated in place on every push. */
async function upsertComment(env: Environment, pullRequest: number, body: string): Promise<Result<void, ReportError>> {
  const comments = z.array(z.object({ id: z.number().int(), body: z.string().optional(), user: z.object({ login: z.string() }).nullable() }));
  for (let page = 1; page <= 10; page++) {
    const listed = await github(env, "GET", `repos/${env.GITHUB_REPOSITORY}/issues/${pullRequest}/comments?per_page=100&page=${page}`);
    if (listed.kind === "error") return listed;
    const parsed = comments.safeParse(listed.value);
    if (!parsed.success) return err({ code: "REPORT_GITHUB_RESPONSE_INVALID" });
    const existing = parsed.data.find(comment => comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(REPORT_MARKER));
    if (existing) {
      const updated = await github(env, "PATCH", `repos/${env.GITHUB_REPOSITORY}/issues/comments/${existing.id}`, { body });
      return updated.kind === "error" ? updated : ok(undefined);
    }
    if (parsed.data.length < 100) break;
  }
  const created = await github(env, "POST", `repos/${env.GITHUB_REPOSITORY}/issues/${pullRequest}/comments`, { body });
  return created.kind === "error" ? created : ok(undefined);
}

async function main(): Promise<Result<void, ReportError>> {
  const parsed = environment.safeParse(process.env);
  if (!parsed.success) return err({ code: "REPORT_ENVIRONMENT_INVALID" });
  const env = parsed.data;
  const payloadText = await attempt("REPORT_EVENT_UNREADABLE", () => readFile(env.GITHUB_EVENT_PATH, "utf8"));
  if (payloadText.kind === "error") return payloadText;
  const payload = json(payloadText.value);
  if (payload.kind === "error") return payload;
  const needsValue = json(env.REPORT_NEEDS);
  if (needsValue.kind === "error") return needsValue;
  const needs = parseNeeds(needsValue.value);
  if (needs.kind === "error") return needs;
  const validation = await readValidation(env.REPORT_ARTIFACTS, needs.value.jobs, needs.value.groups);
  if (validation.kind === "error") return validation;
  const fork = await readFork(env.REPORT_ARTIFACTS);
  if (fork.kind === "error") return fork;
  const run = runKind(env.GITHUB_EVENT_NAME, payload.value);
  const pr = z.object({ pull_request: z.object({ number: z.number().int().positive() }) }).safeParse(payload.value);
  if (run === "pull_request" && !pr.success) return err({ code: "REPORT_PULL_REQUEST_MISSING" });
  const now = new Date();
  const weekly = run === "weekly" ? weeklyChanges(now) : ok(undefined);
  if (weekly.kind === "error") return weekly;
  const body = renderReport({
    run, repository: env.GITHUB_REPOSITORY, serverUrl: env.GITHUB_SERVER_URL, runId: env.GITHUB_RUN_ID, sha: env.GITHUB_SHA,
    pullRequest: pr.success ? some(pr.data.pull_request.number) : none(),
    jobs: needs.value.jobs, ...validation.value, fork: fork.value,
    changes: weekly.value ? some(weekly.value) : none(),
  });
  const summary = await attempt("REPORT_SUMMARY_UNWRITABLE", () => appendFile(env.GITHUB_STEP_SUMMARY, body));
  if (summary.kind === "error") return summary;
  switch (run) {
    case "pull_request":
      return pr.success ? upsertComment(env, pr.data.pull_request.number, body) : err({ code: "REPORT_PULL_REQUEST_MISSING" });
    case "weekly": {
      const created = await github(env, "POST", `repos/${env.GITHUB_REPOSITORY}/issues`,
        { title: `Fusion weekly report: week of ${day(now)}`, body });
      return created.kind === "error" ? created : ok(undefined);
    }
    case "master":
    case "manual":
      return ok(undefined);
  }
}

void main().then(result => {
  if (result.kind === "error") {
    console.error(JSON.stringify({ check: "ci-report", ...result.error }));
    process.exitCode = 1;
  } else console.log(JSON.stringify({ check: "ci-report", status: "published" }));
}).catch(() => {
  console.error(JSON.stringify({ check: "ci-report", code: "REPORT_UNEXPECTED_FAILURE" }));
  process.exitCode = 1;
});

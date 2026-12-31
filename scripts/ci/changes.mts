/** GitHub adapter: selects Validate jobs from the PR merge commit's diff against its base and writes job outputs. */
import { execFileSync } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseGroups } from "./integration-groups.mjs";
import { JOBS, fullSelection, previewInput, selectJobs, type Selection } from "./change-selection.mts";

interface ChangesError { code: string }
const environment = z.object({
  GITHUB_EVENT_NAME: z.enum(["pull_request", "push", "schedule", "workflow_dispatch"]),
  GITHUB_OUTPUT: z.string().min(1),
  GITHUB_STEP_SUMMARY: z.string().min(1),
});

/** A PR checkout is the merge commit: its first parent is the base tip, so this is the complete PR diff. */
function changedFiles(): Result<string[], ChangesError> {
  let text: string;
  try {
    text = execFileSync("git", ["diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  } catch { return err({ code: "CHANGES_GIT_DIFF_FAILED" }); }
  return ok(text.split("\0").filter(Boolean));
}

async function main(): Promise<Result<Selection, ChangesError>> {
  const parsed = environment.safeParse(process.env);
  if (!parsed.success) return err({ code: "CHANGES_ENVIRONMENT_INVALID" });
  const env = parsed.data;
  let selection = fullSelection(), files: string[] = [];
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    const changed = changedFiles();
    if (changed.kind === "error") return changed;
    files = changed.value;
    const filter = parseGroups(process.env.CI_FILTER_GROUPS || "[]");
    if (filter.kind === "error") return filter;
    selection = selectJobs(files, filter.value);
  }
  const lintWorkflows = env.GITHUB_EVENT_NAME !== "pull_request" || files.some(path => path.startsWith(".github/workflows/"));
  const outputs = JOBS.map(job => `${job}=${selection[job]}\n`).join("") + `preview=${files.some(previewInput)}\nindexer_images=${selection.indexerImages}\ngroups=${JSON.stringify(selection.groups)}\nlint_workflows=${lintWorkflows}\n`;
  const rows = JOBS.map(job => `| ${job} | ${selection[job] ? "run" : "skip"} |`).join("\n");
  const summary = `### Selected validation jobs\n\n${env.GITHUB_EVENT_NAME === "pull_request"
    ? `${files.length} changed file${files.length === 1 ? "" : "s"} against the base branch.` : "Every job runs outside pull requests."}\n\n`
    + `| Job | Selection |\n| --- | --- |\n${rows}\n\n`
    + `Private indexer images: ${selection.indexerImages ? "build" : "skip"}\n\n`
    + `Affected integration groups: ${selection.proposed.join(", ") || "none"}\n\nRunning: ${selection.groups.join(", ") || "none"}\n`;
  try {
    await appendFile(env.GITHUB_OUTPUT, outputs);
    await appendFile(env.GITHUB_STEP_SUMMARY, summary);
  } catch { return err({ code: "CHANGES_OUTPUT_UNWRITABLE" }); }
  return ok(selection);
}

void main().then(result => {
  if (result.kind === "error") {
    console.error(JSON.stringify({ check: "ci-changes", ...result.error }));
    process.exitCode = 1;
  } else console.log(JSON.stringify({ check: "ci-changes", selection: result.value }));
}).catch(() => {
  console.error(JSON.stringify({ check: "ci-changes", code: "CHANGES_UNEXPECTED_FAILURE" }));
  process.exitCode = 1;
});

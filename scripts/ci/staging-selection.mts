import { execFileSync } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { releaseDecision, verifiedRevision, type HistoryReader } from "./staging-decision.mjs";

const environment = z.object({
  GITHUB_REPOSITORY: z.literal("investifi/base-stock-maxxing"),
  GITHUB_REF: z.literal("refs/heads/master"), GITHUB_EVENT_NAME: z.literal("push"),
  GITHUB_RUN_ID: z.string().regex(/^[1-9]\d*$/), GITHUB_SHA: z.string().regex(/^[a-f0-9]{40}$/),
  GITHUB_OUTPUT: z.string().min(1), GITHUB_STEP_SUMMARY: z.string().min(1),
});

const readHistory: HistoryReader = async path => {
  try {
    const response = await fetch("https://api.github.com/repos/investifi/base-stock-maxxing/actions/" + path, {
      headers: { authorization: "Bearer " + process.env.GITHUB_TOKEN }, redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return err({ code: "HISTORY_UNAVAILABLE" });
    const body: unknown = await response.json();
    return ok(body);
  } catch { return err({ code: "HISTORY_UNAVAILABLE" }); }
};

function compare(base: string, target: string): Result<string[], { code: "INCOMPLETE_DIFF" }> {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", base, target]);
    const output = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", base, target],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    return ok(output.split("\0").filter(Boolean));
  } catch { return err({ code: "INCOMPLETE_DIFF" }); }
}

async function main(): Promise<Result<void, { code: string }>> {
  const parsed = environment.safeParse(process.env);
  if (!parsed.success) return err({ code: "INVALID_RELEASE_CONTEXT" });
  const env = parsed.data;
  const revision = await verifiedRevision(env.GITHUB_SHA, env.GITHUB_RUN_ID, readHistory);
  const changes = revision.kind === "ok" ? compare(revision.value, env.GITHUB_SHA) : err({ code: "INCOMPLETE_DIFF" as const });
  const decision = releaseDecision(revision, changes, process.env.CI_SKIP_DOCS_DEPLOY === "true");
  try {
    await appendFile(env.GITHUB_STEP_SUMMARY, `\nStaging target ${env.GITHUB_SHA}, last verified ${revision.kind === "ok" ? revision.value : "unknown"}\n\n`
      + `${decision.deploy ? "Deploy" : "Skip"} (${decision.reason})\n`);
    await appendFile(env.GITHUB_OUTPUT, `deploy=${decision.deploy}\n`);
  } catch { return err({ code: "RELEASE_DECISION_WRITE_FAILED" }); }
  return ok(undefined);
}

void main().then(result => {
  if (result.kind === "error") {
    console.error(result.error.code);
    process.exitCode = 1;
  }
}).catch(() => {
  console.error("RELEASE_SELECTION_UNEXPECTED_FAILURE");
  process.exitCode = 1;
});

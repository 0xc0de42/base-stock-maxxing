import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { documentationOnly } from "./change-selection.mjs";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const runs = z.object({ workflow_runs: z.array(z.object({
  id: z.number().int().positive(), head_sha: sha, head_branch: z.literal("master"), event: z.literal("push"),
  path: z.literal(".github/workflows/validate.yml"), run_attempt: z.number().int().positive(),
  conclusion: z.string().nullable(),
})) });
const jobs = z.object({ total_count: z.number().int(), jobs: z.array(z.object({
  name: z.string(), head_sha: sha, conclusion: z.string().nullable(),
  steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })).optional(),
})) });
type HistoryError = { code: "HISTORY_UNAVAILABLE" | "UNVERIFIED_RELEASE" | "AMBIGUOUS_HISTORY" };
export type HistoryReader = (path: string) => Promise<Result<unknown, HistoryError>>;

/** Only trust the serialized master workflow. A failed or retried run breaks the chain of evidence. */
export async function verifiedRevision(target: string, runId: string, read: HistoryReader): Promise<Result<string, HistoryError>> {
  const response = await read("workflows/validate.yml/runs?event=push&branch=master&per_page=10");
  if (response.kind === "error") return response;
  const history = runs.safeParse(response.value);
  if (!history.success) return err({ code: "HISTORY_UNAVAILABLE" });
  const [current, ...prior] = history.data.workflow_runs;
  if (!current || String(current.id) !== runId || current.head_sha !== target || current.run_attempt !== 1)
    return err({ code: "AMBIGUOUS_HISTORY" });
  for (const run of prior) {
    if (run.conclusion !== "success" || run.run_attempt !== 1 || run.id >= current.id)
      return err({ code: "AMBIGUOUS_HISTORY" });
    const result = await read(`runs/${run.id}/jobs?per_page=100`);
    if (result.kind === "error") return result;
    const parsed = jobs.safeParse(result.value);
    if (!parsed.success || parsed.data.total_count !== parsed.data.jobs.length ||
        parsed.data.jobs.some(job => job.head_sha !== run.head_sha)) return err({ code: "HISTORY_UNAVAILABLE" });
    const { jobs: entries } = parsed.data;
    if (entries.some(job => job.name === "Deploy staging / Activate and verify staging" && job.conclusion === "success"
      && job.steps?.some(step => step.name === "Record verified staging revision" && step.conclusion === "success")))
      return ok(run.head_sha);
    // Traverse only explicitly recorded docs skips. A missing rollout alone proves nothing.
    if (!entries.some(job => job.name === "Select validation jobs" && job.conclusion === "success" &&
      job.steps?.some(step => step.name === "Record documentation-only staging skip" && step.conclusion === "success")))
      return err({ code: "UNVERIFIED_RELEASE" });
  }
  return err({ code: "UNVERIFIED_RELEASE" });
}

export type ReleaseDecision =
  | { deploy: false; reason: "DOCUMENTATION_ONLY" }
  | { deploy: true; reason: HistoryError["code"] | "INCOMPLETE_DIFF" | "RELEASE_INPUTS" | "OBSERVE_ONLY" };

export function releaseDecision(revision: Result<string, HistoryError>, changed: Result<readonly string[], { code: "INCOMPLETE_DIFF" }>,
  enabled: boolean): ReleaseDecision {
  if (revision.kind === "error") return { deploy: true, reason: revision.error.code };
  if (changed.kind === "error") return { deploy: true, reason: changed.error.code };
  if (!documentationOnly(changed.value)) return { deploy: true, reason: "RELEASE_INPUTS" };
  return enabled ? { deploy: false, reason: "DOCUMENTATION_ONLY" } : { deploy: true, reason: "OBSERVE_ONLY" };
}

/** Release `populate` phase: append this commit's demo batch to the existing fork after the
 * application is committed. Pure command rendering and outcome parsing; staging-release.mts runs them. */
import { z } from "zod";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { APP_ORIGIN, COMPOSE_PROJECT, revision, shellQuote as q, type DeployError } from "./staging-policy.mjs";
import { manifestReportSchema, type ManifestReport } from "../demo/batch/summary.ts";

/** Releases keep the running Anvil. Without a history limit a batch would run it out of memory.
 * `docker exec` inherits the setting the container was started with. */
export const historyBoundedBody = (anvil: string) =>
  `docker exec ${q(anvil)} node -e ${q(
    'const state = require("node:fs").statSync("/demo/chain/state.json", { throwIfNoEntry: false });' +
    'process.stdout.write(process.env.ANVIL_PRUNE_HISTORY ? "bounded" + (state ? " " + state.size : "") : "unbounded")'
  )}`;
export function historyBounded(output: string): Result<{ snapshotBytes?: number }, DeployError> {
  const text = output.trim();
  if (text === "unbounded") return err({ code: "ANVIL_HISTORY_UNBOUNDED" });
  if (text === "bounded") return ok({}); // Before the first scheduled save.
  const bytes = /^bounded ([0-9]+)$/.exec(text)?.[1];
  return bytes && Number.isSafeInteger(Number(bytes))
    ? ok({ snapshotBytes: Number(bytes) }) : err({ code: "ANVIL_HISTORY_UNREADABLE" });
}

/** Bounded below the workflow step timeout; the journal resumes an interrupted batch on the next release of this SHA. */
export const POPULATE_TIMEOUT_SECONDS = 45 * 60;
export const batchContainer = (sha: string) => `${COMPOSE_PROJECT}-batch-${sha.slice(0, 12)}`;

/**
 * Runs the one-shot bootstrap job in batch mode with the candidate image, sharing Anvil's
 * network namespace. Anvil, Caddy, backend and index workers stay running. The job's output stays
 * in the release directory; only its last non-empty line (the outcome) and exit status leave the host.
 */
export function populateBody(composeCommand: string, directory: string, sha: string, walletOrigin: string): string {
  const log = directory + "/populate.log";
  return `status=0\n` +
    `timeout --signal=TERM --kill-after=60s ${POPULATE_TIMEOUT_SECONDS} ${composeCommand} --profile jobs run --rm --no-deps -T ` +
    `--name ${q(batchContainer(sha))} -e ${q("FRONTEND_URL=" + APP_ORIGIN)} -e ${q("DEMO_WALLET_RPC_ORIGIN=" + walletOrigin)} ` +
    `-e DEMO_RPC_READ_CONCURRENCY=1 bootstrap node node_modules/.cache/fusion-demo/bootstrap.cjs --batch ${q(sha)} ` +
    `> ${q(log)} 2>&1 || status=$?\nchmod 600 ${q(log)}\n` +
    `awk 'NF { line = $0 } END { print line }' ${q(log)}\nprintf '%s\\n' "$status"`;
}

/** Stops a batch job left behind by a lost runner, so a released lease never hides a live writer. */
export const stopBatchJob = (sha: string) =>
  `if docker container inspect ${q(batchContainer(sha))} >/dev/null 2>&1; then docker stop --time 90 ${q(batchContainer(sha))} >/dev/null; fi\n`;

const phase = z.enum(["unreserved", "reserved", "funded", "originals", "complete"]);
const outcome = z.discriminatedUnion("status", [
  z.object({ check: z.literal("demo-batch"), status: z.literal("complete"), sha: z.string(), resumed: z.boolean(),
    start: z.int().nonnegative(), end: z.int().nonnegative(), manifest: manifestReportSchema }).strict(),
  z.object({ check: z.literal("demo-batch"), status: z.literal("failed"), sha: z.string(), phase,
    code: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/), manifest: manifestReportSchema }).strict(),
]);
export type BatchOutcome = z.infer<typeof outcome>;

/**
 * Release evidence for the batch: either the job's own outcome or a stable runner-side code, with the
 * summary of `/demo/batches/<sha>/manifest.json` (partial when the batch stopped early) when one was written.
 */
export type PopulateEvidence =
  | { check: "staging-populate"; status: "complete"; sourceSha: string; resumed: boolean; startBlock: number; endBlock: number;
      manifest: ManifestReport }
  | { check: "staging-populate"; status: "failed"; sourceSha: string; phase: z.infer<typeof phase> | "unknown"; code: string;
      manifest: ManifestReport };

export function parsePopulateOutput(text: string, sha: string): Result<BatchOutcome, DeployError> {
  const lines = text.trim().split("\n");
  if (lines.length !== 2 || !/^\d{1,3}$/.test(lines[1])) return err({ code: "BATCH_OUTCOME_UNREADABLE" });
  let raw: unknown;
  try { raw = JSON.parse(lines[0]); } catch { return err({ code: "BATCH_OUTCOME_UNREADABLE" }); }
  const parsed = outcome.safeParse(raw);
  if (!parsed.success || parsed.data.sha !== sha) return err({ code: "BATCH_OUTCOME_UNREADABLE" });
  // A complete outcome must come from a successful job, a failed one from a failed job.
  if ((parsed.data.status === "complete") !== (lines[1] === "0")) return err({ code: "BATCH_OUTCOME_INCONSISTENT" });
  return ok(parsed.data);
}

export function populateEvidence(sha: string, result: Result<BatchOutcome, DeployError>): PopulateEvidence {
  if (!revision(sha)) return { check: "staging-populate", status: "failed", sourceSha: "invalid", phase: "unknown", code: "INVALID_SOURCE_SHA",
    manifest: { status: "unavailable", code: "INVALID_SOURCE_SHA" } };
  // Without a readable outcome line the job's manifest summary is unknown, not absent.
  if (result.kind === "error") return { check: "staging-populate", status: "failed", sourceSha: sha, phase: "unknown", code: result.error.code,
    manifest: { status: "unavailable", code: result.error.code } };
  const value = result.value;
  switch (value.status) {
    case "complete": return { check: "staging-populate", status: "complete", sourceSha: sha, resumed: value.resumed,
      startBlock: value.start, endBlock: value.end, manifest: value.manifest };
    case "failed": return { check: "staging-populate", status: "failed", sourceSha: sha, phase: value.phase, code: value.code,
      manifest: value.manifest };
  }
}

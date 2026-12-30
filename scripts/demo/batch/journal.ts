import { join } from "node:path";
import { z } from "zod";
import { addressSchema, err, hashSchema, ok, type Option, type Result } from "@fusion/catalog-contracts";
import { VAULT_FEE_DEFAULTS, VAULT_FIRST_PURCHASE } from "../../../frontend/src/fusion/index/vaultFees";
import { hashValue } from "../../../frontend/src/fusion/live/units";
import { activity } from "../curated/collection";
import { creators, recipes } from "../curated/recipes";
import artwork from "../curated/artwork.json";
import { originalStocks } from "../original-stocks";
import { showcase } from "../showcase";
import { CURATED_SLOTS, type ReleaseTag } from "./naming";
import type { ManifestReport } from "./summary";

/**
 * One directory per master commit under `/demo/batches/<sha>/`:
 *
 *   batch.json            this journal (phase machine below)
 *   population/           original slots: `<symbol>.json` launch records, run.json, seed-approvals.json
 *   curated/run/          curated run.json (operations), context.json, report.json
 *
 * The launch records keep the formats written by the fresh preset runners, so a
 * manifest can be derived from batch.json plus these files without new evidence.
 */
export function batchPaths(root: string, sha: string) {
  const dir = join(root, "batches", sha);
  return {
    dir,
    journal: join(dir, "batch.json"),
    population: join(dir, "population"),
    curatedRun: join(dir, "curated", "run"),
    /** Held by the batch driver; one batch writes to the fork at a time. */
    lock: join(root, "batches", "active.lock"),
  };
}

const point = z.object({ number: z.int().nonnegative(), hash: hashSchema });
export type ChainPoint = z.infer<typeof point>;
const units = z.string().regex(/^\d+$/);
const topUp = z.object({
  block: point,
  wallets: z.array(z.object({ index: z.int().nonnegative(), address: addressSchema, usdcMinted: units, ethSet: units.nullable() })),
  receipts: z.array(z.object({ hash: hashSchema, blockNumber: z.int().nonnegative(), blockHash: hashSchema })),
});
export type TopUpEvidence = z.infer<typeof topUp>;

// Version one scheduled every serial in the allocation. Its saved manifests
// remain readable but those jobs cannot run against a different scenario.
const plan = z.discriminatedUnion("version", [
  z.object({ version: z.literal(1), curated: z.literal(CURATED_SLOTS) }),
  z.object({ version: z.literal(2), curated: z.int().positive().max(CURATED_SLOTS), fingerprint: hashSchema }),
]);
const fingerprint = hashValue({
  showcase, originalStocks, recipes, creators, artwork, activity: recipes.map(row => activity(row.id)),
  fees: VAULT_FEE_DEFAULTS, purchase: VAULT_FIRST_PURCHASE,
});
const header = {
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  symbolPrefix: z.string().regex(/^D[0-9A-F]{4}$/),
  nameSuffix: z.string().regex(/^ · r[0-9a-f]{7}$/),
  originals: z.int().min(2),
  startedAt: z.iso.datetime(),
  /** Head when the batch was reserved, before any batch write. Launch scans start here. */
  start: point,
};
const funded = { ...header, topUp };
const originals = { ...funded, originalsEnd: point };
export const batchJournalSchema = plan.and(z.discriminatedUnion("phase", [
  z.object({ ...header, phase: z.literal("reserved") }),
  z.object({ ...funded, phase: z.literal("funded") }),
  z.object({ ...originals, phase: z.literal("originals") }),
  z.object({ ...originals, phase: z.literal("complete"), end: point, completedAt: z.iso.datetime() }),
]));
export type BatchJournal = z.infer<typeof batchJournalSchema>;
type Phase<P extends BatchJournal["phase"]> = Extract<BatchJournal, { phase: P }>;

export interface BatchRequest { tag: ReleaseTag; originals: number }

export function matchesPlan(journal: BatchJournal, { tag, originals }: BatchRequest): boolean {
  return journal.version === 2 && journal.fingerprint === fingerprint && journal.curated === recipes.length &&
    journal.sha === tag.sha && journal.symbolPrefix === "D" + tag.prefix &&
    journal.nameSuffix === " · r" + tag.short && journal.originals === originals;
}

export type BatchStep =
  | { kind: "reserve" }
  | { kind: "top-up"; journal: Phase<"reserved"> }
  | { kind: "originals"; journal: Phase<"funded"> }
  | { kind: "curated"; journal: Phase<"originals"> }
  | { kind: "done"; journal: Phase<"complete"> };

export type BatchJournalError = "BATCH_JOURNAL_INVALID" | "BATCH_JOURNAL_MISMATCH";

/** Rerunning the same commit resumes from its journal; it never reserves a second batch. */
export function resumeBatch(saved: Option<unknown>, request: BatchRequest): Result<BatchStep, BatchJournalError> {
  if (saved.kind === "none") return ok({ kind: "reserve" });
  const parsed = batchJournalSchema.safeParse(saved.value);
  if (!parsed.success) return err("BATCH_JOURNAL_INVALID");
  const journal = parsed.data;
  if (!matchesPlan(journal, request))
    return err("BATCH_JOURNAL_MISMATCH");
  switch (journal.phase) {
    case "reserved": return ok({ kind: "top-up", journal });
    case "funded": return ok({ kind: "originals", journal });
    case "originals": return ok({ kind: "curated", journal });
    case "complete": return ok({ kind: "done", journal });
  }
}

export function reserveBatch(request: BatchRequest, start: ChainPoint, now: Date): Phase<"reserved"> {
  return { version: 2, fingerprint, phase: "reserved", sha: request.tag.sha, symbolPrefix: "D" + request.tag.prefix,
    nameSuffix: " · r" + request.tag.short, originals: request.originals, curated: recipes.length,
    startedAt: now.toISOString(), start };
}

export const recordTopUp = (journal: Phase<"reserved">, evidence: TopUpEvidence): Phase<"funded"> =>
  ({ ...journal, phase: "funded", topUp: evidence });
export const recordOriginals = (journal: Phase<"funded">, end: ChainPoint): Phase<"originals"> =>
  ({ ...journal, phase: "originals", originalsEnd: end });
export const recordComplete = (journal: Phase<"originals">, end: ChainPoint, now: Date): Phase<"complete"> =>
  ({ ...journal, phase: "complete", end, completedAt: now.toISOString() });

/** Result of one batch run, before its manifest is recorded. */
export type BatchRun =
  | { check: "demo-batch"; status: "complete"; sha: string; resumed: boolean; start: number; end: number }
  | { check: "demo-batch"; status: "failed"; sha: string; phase: BatchJournal["phase"] | "unreserved"; code: string };

/** Final stdout line of the batch driver. The release coordinator parses only this line. */
export type BatchOutcome = BatchRun & { manifest: ManifestReport };

/** Stable, secret-free failure codes only: never an RPC URL or a raw message. */
export function failureCode(error: unknown): string {
  if (typeof error === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(error)) return error;
  if (error instanceof Error && "code" in error && typeof error.code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code))
    return error.code;
  return "BATCH_STEP_FAILED";
}

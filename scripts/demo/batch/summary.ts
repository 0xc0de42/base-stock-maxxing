import { z } from "zod";
import { optionSchema, uint256Schema } from "@fusion/catalog-contracts";

/**
 * Check result of one launch, from its journaled evidence:
 * verified   all receipts confirmed and the runner's on-chain verification passed
 * failed     the curated runner recorded a failure code
 * pending    a transaction was sent but has no confirmed receipt in the journal
 * blocked    the curated runner did not attempt it (missing dependency, route, artwork)
 * planned    the curated runner reported it but never processed it
 * unverified receipts are journaled but the final verification did not run
 * invalid    the journaled record does not match its schema
 * missing    no record of this launch
 */
export const launchStatusSchema = z.enum(["verified", "failed", "pending", "blocked", "planned", "unverified", "invalid", "missing"]);
export type LaunchStatus = z.infer<typeof launchStatusSchema>;
export const LAUNCH_STATUSES = launchStatusSchema.options;

/** A sum over the launches that have the value; `missing` counts the launches that do not. */
export const knownTotalSchema = z.strictObject({ value: uint256Schema, missing: z.int().nonnegative() });
export type KnownTotal = z.infer<typeof knownTotalSchema>;

const count = z.int().nonnegative();
export const batchSummarySchema = z.strictObject({
  status: z.enum(["complete", "partial"]),
  launches: z.int().nonnegative(),
  byStatus: z.strictObject({ verified: count, failed: count, pending: count, blocked: count, planned: count,
    unverified: count, invalid: count, missing: count }),
  gasUsed: knownTotalSchema,
  feeWei: knownTotalSchema,
  spentUsdc: knownTotalSchema,
  /** Blocks written by the batch: start head + 1 through the end head, when the end is journaled. */
  blocks: z.strictObject({ first: z.int().nonnegative(), last: optionSchema(z.int().nonnegative()) }),
});
export type BatchSummary = z.infer<typeof batchSummarySchema>;

/** What the batch driver reports about `/demo/batches/<sha>/manifest.json` in its outcome line. */
export const manifestReportSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("written"), summary: batchSummarySchema }),
  z.strictObject({ status: z.literal("unavailable"), code: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/) }),
]);
export type ManifestReport = z.infer<typeof manifestReportSchema>;

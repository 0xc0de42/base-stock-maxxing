import { z } from "zod";
import {
  addressSchema, err, hashSchema, none, ok, optionSchema, some, uint256Schema, type Option, type Result,
} from "@fusion/catalog-contracts";
import type { BatchJournal, ChainPoint } from "./journal";
import { launchStatusSchema, type BatchSummary, type KnownTotal, type LaunchStatus } from "./summary";

/**
 * `/demo/batches/<sha>/manifest.json`: what one release batch launched, derived only from its
 * journal, launch records and the receipts of the journaled transactions. A value that the
 * evidence does not contain is `none`, never a default.
 */
export const MANIFEST_VERSION = 1;

const point = z.strictObject({ number: z.int().nonnegative(), hash: hashSchema });
const code = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);
const receiptFacts = z.strictObject({
  block: z.int().nonnegative(), status: z.enum(["success", "reverted"]), from: addressSchema,
  gasUsed: uint256Schema, feeWei: uint256Schema,
});
export type ReceiptFacts = z.infer<typeof receiptFacts>;
const transaction = z.strictObject({ step: z.string().regex(/^[a-z]+$/), hash: hashSchema, receipt: optionSchema(receiptFacts) });
const constituent = z.strictObject({ address: optionSchema(addressSchema), targetBps: optionSchema(z.int().positive().max(10_000)) });
const token = z.strictObject({
  origin: z.enum(["original", "curated"]),
  serial: z.int().positive(),
  symbol: z.string().min(1).max(25),
  name: z.string().min(1).max(50),
  /** The factory issues the share token at the vault address. */
  vault: optionSchema(addressSchema),
  /** Sender of the journaled creation transaction, from its receipt. */
  creator: optionSchema(addressSchema),
  constituents: optionSchema(z.array(constituent)),
  status: launchStatusSchema,
  reason: optionSchema(code),
  transactions: z.array(transaction),
  /** Present only when every journaled step has a receipt. */
  gasUsed: optionSchema(uint256Schema),
  feeWei: optionSchema(uint256Schema),
  /** USDC (raw, 6 decimals) paid by creation and purchases; present only for verified launches. */
  spentUsdc: optionSchema(uint256Schema),
});
export type ManifestToken = z.infer<typeof token>;
const header = {
  version: z.literal(MANIFEST_VERSION),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  symbolPrefix: z.string().regex(/^D[0-9A-F]{4}$/),
  nameSuffix: z.string().regex(/^ · r[0-9a-f]{7}$/),
  startedAt: z.iso.datetime(),
  writtenAt: z.iso.datetime(),
  /** Head before the batch's first write. The batch's blocks start at `start.number + 1`. */
  start: point,
  tokens: z.array(token),
};
export const batchManifestSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...header, status: z.literal("complete"), completedAt: z.iso.datetime(), end: point }),
  /** Written when a batch stops before its journal is complete. */
  z.strictObject({ ...header, status: z.literal("partial"), phase: z.enum(["reserved", "funded", "originals"]),
    stop: optionSchema(code), end: optionSchema(point) }),
]);
export type BatchManifest = z.infer<typeof batchManifestSchema>;

export type ManifestParseError = "BATCH_MANIFEST_VERSION" | "BATCH_MANIFEST_INVALID";
export function parseBatchManifest(value: unknown): Result<BatchManifest, ManifestParseError> {
  const versioned = z.looseObject({ version: z.unknown() }).safeParse(value);
  if (versioned.success && versioned.data.version !== MANIFEST_VERSION) return err("BATCH_MANIFEST_VERSION");
  const parsed = batchManifestSchema.safeParse(value);
  return parsed.success ? ok(parsed.data) : err("BATCH_MANIFEST_INVALID");
}

/** One original slot: its planned identity and the raw `population/<symbol>.json`, if any. */
export interface OriginalSource {
  serial: number; symbol: string; name: string;
  record: Option<unknown>;
  /** Planned weights by constituent address, when the plan can be resolved. */
  targets: Option<ReadonlyMap<string, number>>;
}

/** One curated recipe: its identity, its scheduled operation keys and the runner's evidence. */
export interface CuratedSource {
  serial: number; symbol: string; name: string;
  /** Operation keys in order, e.g. `AI-create`, `AI-buy`. The first is the creation. */
  steps: readonly string[];
  operations: Option<Readonly<Record<string, CuratedOperation>>>;
  report: Option<unknown>;
}
export type CuratedOperation =
  | { state: "intent"; kind: string; amount: string }
  | { state: "sent" | "confirmed"; kind: string; amount: string; hash: string };

export interface ManifestInput {
  journal: BatchJournal;
  /** Failure code of the run that stopped the batch, if it stopped early. */
  stop: Option<string>;
  writtenAt: Date;
  originals: readonly OriginalSource[];
  curated: readonly CuratedSource[];
  /** Receipt facts by lowercase transaction hash; a hash without a receipt maps to `none`. */
  receipts: ReadonlyMap<string, Option<ReceiptFacts>>;
}

const units = z.string().regex(/^\d+$/);
const originalRecord = z.looseObject({
  symbol: z.string(), vault: addressSchema,
  creation: hashSchema.optional(), creationHash: hashSchema.optional(),
  deposit: hashSchema.optional(), depositHash: hashSchema.optional(),
  creatorSpent: units.optional(), traderSpent: units.optional(), complete: z.boolean().optional(),
  review: z.looseObject({ legs: z.array(z.looseObject({ asset: addressSchema })) }).optional(),
});
const reportRow = z.looseObject({
  symbol: z.string(), address: addressSchema.optional(),
  status: z.enum(["verified", "failed", "pending", "blocked", "planned"]), reason: z.string().optional(),
  assets: z.array(z.looseObject({ address: addressSchema.optional(), bps: z.int().positive().max(10_000) })),
});

/** Every transaction hash the manifest needs a receipt for. */
export function manifestHashes(originals: readonly OriginalSource[], curated: readonly CuratedSource[]): string[] {
  const hashes: string[] = [];
  for (const source of originals) for (const step of originalSteps(source)) if (step.hash.kind === "some") hashes.push(step.hash.value);
  for (const source of curated) for (const step of curatedSteps(source)) if (step.hash.kind === "some") hashes.push(step.hash.value);
  return [...new Set(hashes.map(hash => hash.toLowerCase()))];
}

interface Step { step: string; hash: Option<string> }

function originalSteps(source: OriginalSource): Step[] {
  if (source.record.kind === "none") return [];
  const row = originalRecord.safeParse(source.record.value);
  if (!row.success) return [];
  const hash = (value: string | undefined) => value === undefined ? none<string>() : some(value);
  const steps = [{ step: "creation", hash: hash(row.data.creation ?? row.data.creationHash) }];
  // A purchase step exists once it was claimed; before that only the creation is journaled.
  const purchase = row.data.deposit ?? row.data.depositHash;
  if (purchase !== undefined || row.data.traderSpent !== undefined) steps.push({ step: "purchase", hash: hash(purchase) });
  return steps;
}

function curatedSteps(source: CuratedSource): Step[] {
  if (source.operations.kind === "none") return [];
  const operations = source.operations.value;
  return source.steps.flatMap(key => {
    const op = operations[key];
    if (op === undefined) return [];
    return [{ step: key.slice(key.lastIndexOf("-") + 1), hash: op.state === "intent" ? none<string>() : some(op.hash) }];
  });
}

const sum = (values: readonly bigint[]) => values.reduce((a, b) => a + b, 0n);

/** Gas and fees are known only when every journaled step of the launch has a receipt. */
function transactions(steps: Step[], receipts: ManifestInput["receipts"]) {
  const listed = steps.flatMap(({ step, hash }) => hash.kind === "some"
    ? [{ step, hash: hash.value, receipt: receipts.get(hash.value.toLowerCase()) ?? none<ReceiptFacts>() }] : []);
  const facts = listed.flatMap(tx => tx.receipt.kind === "some" ? [tx.receipt.value] : []);
  const complete = steps.length > 0 && facts.length === steps.length;
  return {
    listed,
    gasUsed: complete ? some(String(sum(facts.map(f => BigInt(f.gasUsed))))) : none<string>(),
    feeWei: complete ? some(String(sum(facts.map(f => BigInt(f.feeWei))))) : none<string>(),
    creator: listed[0]?.step === "creation" || listed[0]?.step === "create"
      ? listed[0].receipt.kind === "some" ? some(listed[0].receipt.value.from) : none<string>() : none<string>(),
  };
}

function originalToken(source: OriginalSource, receipts: ManifestInput["receipts"]): ManifestToken {
  const base = { origin: "original" as const, serial: source.serial, symbol: source.symbol, name: source.name };
  const empty = { vault: none(), creator: none(), constituents: none(), transactions: [], gasUsed: none(), feeWei: none(),
    spentUsdc: none() };
  if (source.record.kind === "none") return { ...base, ...empty, status: "missing", reason: none() };
  const parsed = originalRecord.safeParse(source.record.value);
  if (!parsed.success || parsed.data.symbol !== source.symbol)
    return { ...base, ...empty, status: "invalid", reason: some("RECORD_INVALID") };
  const row = parsed.data;
  const steps = originalSteps(source);
  const txs = transactions(steps, receipts);
  const reverted = txs.listed.some(tx => tx.receipt.kind === "some" && tx.receipt.value.status === "reverted");
  const confirmed = row.creation !== undefined && row.deposit !== undefined;
  const status: LaunchStatus = reverted ? "failed" : !confirmed ? "pending" : row.complete === true ? "verified" : "unverified";
  const target = (address: string) => {
    const bps = source.targets.kind === "some" ? source.targets.value.get(address.toLowerCase()) : undefined;
    return bps === undefined ? none<number>() : some(bps);
  };
  return {
    ...base, status, reason: reverted ? some("TRANSACTION_REVERTED") : none(),
    vault: some(row.vault), creator: txs.creator,
    constituents: row.review ? some(row.review.legs.map(leg => ({ address: some(leg.asset), targetBps: target(leg.asset) }))) : none(),
    transactions: txs.listed, gasUsed: txs.gasUsed, feeWei: txs.feeWei,
    spentUsdc: status === "verified" && row.creatorSpent !== undefined && row.traderSpent !== undefined
      ? some(String(BigInt(row.creatorSpent) + BigInt(row.traderSpent))) : none(),
  };
}

function curatedToken(source: CuratedSource, receipts: ManifestInput["receipts"]): ManifestToken {
  const base = { origin: "curated" as const, serial: source.serial, symbol: source.symbol, name: source.name };
  const steps = curatedSteps(source);
  const txs = transactions(steps, receipts);
  const report = source.report.kind === "some" ? reportRow.safeParse(source.report.value) : undefined;
  const operations = source.operations.kind === "some" ? source.operations.value : {};
  const creation = operations[source.steps[0] ?? ""];
  const vault = report?.success && report.data.address ? some(report.data.address) : none<string>();
  let status: LaunchStatus;
  if (report === undefined)
    status = steps.length === 0 ? "missing" : source.steps.some(key => operations[key] !== undefined && operations[key].state !== "confirmed")
      ? "pending" : "unverified";
  else if (!report.success || report.data.symbol !== source.symbol) status = "invalid";
  else status = report.data.status;
  const reason = report?.success && report.data.reason !== undefined && code.safeParse(report.data.reason).success
    ? some(report.data.reason) : status === "invalid" ? some("REPORT_INVALID") : none<string>();
  const paid = source.steps.map(key => operations[key]).filter(op => op?.state === "confirmed" &&
    (op.kind === "create" || op.kind === "deposit"));
  return {
    ...base, status, reason, vault, creator: creation?.state === "confirmed" ? txs.creator : none(),
    constituents: report?.success ? some(report.data.assets.map(asset => ({
      address: asset.address ? some(asset.address) : none<string>(), targetBps: some(asset.bps) }))) : none(),
    transactions: txs.listed, gasUsed: txs.gasUsed, feeWei: txs.feeWei,
    spentUsdc: status === "verified" ? some(String(sum(paid.map(op => BigInt(op.amount))))) : none(),
  };
}

/** Pure: the manifest for the journal's current phase. A journal that is not complete gives a partial manifest. */
export function buildManifest(input: ManifestInput): BatchManifest {
  const { journal } = input;
  const tokens = [...input.originals.map(source => originalToken(source, input.receipts)),
    ...input.curated.map(source => curatedToken(source, input.receipts))];
  const header = { version: MANIFEST_VERSION, sha: journal.sha, symbolPrefix: journal.symbolPrefix,
    nameSuffix: journal.nameSuffix, startedAt: journal.startedAt, writtenAt: input.writtenAt.toISOString(),
    start: journal.start, tokens } as const;
  switch (journal.phase) {
    case "complete": return { ...header, status: "complete", completedAt: journal.completedAt, end: journal.end };
    case "originals": return { ...header, status: "partial", phase: journal.phase, stop: input.stop, end: some<ChainPoint>(journal.originalsEnd) };
    case "funded":
    case "reserved": return { ...header, status: "partial", phase: journal.phase, stop: input.stop, end: none() };
  }
}

function total(values: readonly Option<string>[]): KnownTotal {
  const known = values.flatMap(value => value.kind === "some" ? [BigInt(value.value)] : []);
  return { value: String(sum(known)), missing: values.length - known.length };
}

/** Pure: counts and totals for release evidence and the comparison command. */
export function summarizeManifest(manifest: BatchManifest): BatchSummary {
  const byStatus: Record<LaunchStatus, number> = { verified: 0, failed: 0, pending: 0, blocked: 0, planned: 0, unverified: 0,
    invalid: 0, missing: 0 };
  for (const token of manifest.tokens) byStatus[token.status] += 1;
  const last = manifest.status === "complete" ? some(manifest.end.number)
    : manifest.end.kind === "some" ? some(manifest.end.value.number) : none<number>();
  return {
    status: manifest.status, launches: manifest.tokens.length, byStatus,
    gasUsed: total(manifest.tokens.map(token => token.gasUsed)),
    feeWei: total(manifest.tokens.map(token => token.feeWei)),
    spentUsdc: total(manifest.tokens.map(token => token.spentUsdc)),
    blocks: { first: manifest.start.number + 1, last },
  };
}

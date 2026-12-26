import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { IndexFeeQuote } from "./types";

export const FEE_MECHANISM_IDS = ["acc", "creator"] as const;
export type FeeMechanismId = (typeof FEE_MECHANISM_IDS)[number];

/** One selected mechanism and its share of the net fee, in basis points. Order is the creator's selection order. */
interface FeeMixEntry {
  id: FeeMechanismId;
  bps: number;
}
export type FeeMix = readonly FeeMixEntry[];

export const DEFAULT_FEE_MIX: FeeMix = [
  { id: "acc", bps: 7_000 },
  { id: "creator", bps: 3_000 },
];

const isFeeMechanismId = (value: unknown): value is FeeMechanismId => FEE_MECHANISM_IDS.some((id) => id === value);

export type FeeMixSplit = { accumulationBps: number; creatorClaimBps: number };

type FeeMixError = "FEE_MIX_INVALID" | "FEE_MIX_INCOMPLETE";

/** A draft can still be incomplete. Reject invalid entries before filling any omitted legs. */
export function parseFeeMix(value: unknown, executionVersion = 5): Result<FeeMix, "FEE_MIX_INVALID"> {
  if (!Array.isArray(value) || executionVersion !== 5) return err("FEE_MIX_INVALID");
  const mix: FeeMixEntry[] = [];
  const seen = new Set<FeeMechanismId>();
  let total = 0;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return err("FEE_MIX_INVALID");
    const id: unknown = "id" in item ? item.id : undefined;
    const bps: unknown = "bps" in item ? item.bps : undefined;
    if (
      !isFeeMechanismId(id) ||
      seen.has(id) ||
      typeof bps !== "number" ||
      !Number.isInteger(bps) ||
      bps < 0 ||
      total + bps > 10_000
    )
      return err("FEE_MIX_INVALID");
    seen.add(id);
    total += bps;
    mix.push({ id, bps });
  }
  return ok(mix);
}

/** Only a fully assigned mix can be reviewed. */
export function feeMixSplit(mix: FeeMix, executionVersion = 5): Result<FeeMixSplit, FeeMixError> {
  const parsed = parseFeeMix(mix, executionVersion);
  if (parsed.kind === "error") return parsed;
  const entries = parsed.value;
  if (entries.reduce((sum, entry) => sum + entry.bps, 0) !== 10_000) return err("FEE_MIX_INCOMPLETE");
  const selected = new Map(entries.map(({ id, bps }) => [id, bps]));
  const accumulationBps = selected.get("acc") ?? 0;
  return ok({ accumulationBps, creatorClaimBps: 10_000 - accumulationBps });
}

/** Adds a mechanism with whatever net fee is still unassigned, or removes it and leaves its share unassigned. */
export function toggleFeeMechanism(mix: FeeMix, id: FeeMechanismId): FeeMix {
  if (mix.some((entry) => entry.id === id)) return mix.filter((entry) => entry.id !== id);
  const assigned = mix.reduce((sum, entry) => sum + entry.bps, 0);
  return [...mix, { id, bps: Math.max(0, 10_000 - assigned) }];
}

/** Display the amounts that the vault credits, including contract rounding. */
export function feeMixAmounts(
  mix: FeeMix,
  amounts: Pick<IndexFeeQuote, "accumulation" | "creator">,
): Map<FeeMechanismId, bigint> {
  const result = new Map<FeeMechanismId, bigint>();
  for (const entry of mix) {
    if (entry.bps > 0) result.set(entry.id, entry.id === "acc" ? amounts.accumulation : amounts.creator);
  }
  return result;
}

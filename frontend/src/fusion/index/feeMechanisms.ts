import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { IndexFeeQuote, StrategyWeights } from "./types";

/** Picker display order. Settlement order is defined by StrategyWeights. */
export const FEE_MECHANISM_IDS = ["acc", "creator", "buyback", "avantis"] as const;

export type FeeMechanismId = (typeof FEE_MECHANISM_IDS)[number];
export type FeeMechanismStatus = "live" | "preview" | "allocation" | "unsupported";

/** V5 credits all previews to the creator. */
const FEE_MECHANISM_STATUS: Record<FeeMechanismId, "live" | "preview"> = {
  acc: "live",
  creator: "live",
  buyback: "preview",
  avantis: "preview",
};

const STRATEGY_STATUS: Record<FeeMechanismId, FeeMechanismStatus> = {
  acc: "live",
  creator: "live",
  buyback: "unsupported",
  avantis: "allocation",
};

export function feeMechanismStatus(id: FeeMechanismId, executionVersion = 5): FeeMechanismStatus {
  if (executionVersion === 5) return FEE_MECHANISM_STATUS[id];
  if (executionVersion === 6) return STRATEGY_STATUS[id];
  return "unsupported";
}

/** Pausing a route blocks operator actions but leaves accrued credit intact. */
type StrategyCreditState =
  | { status: "unsupported" }
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "paused"; idle: bigint }
  | { status: "available"; idle: bigint };

export function strategyCreditState(
  id: FeeMechanismId,
  executionVersion: number,
  read: "loading" | "unavailable" | { idle: unknown; paused: unknown },
): StrategyCreditState {
  if (feeMechanismStatus(id, executionVersion) !== "allocation") return { status: "unsupported" };
  if (read === "loading" || read === "unavailable") return { status: read };
  const { idle, paused } = read;
  if (typeof idle !== "bigint" || idle < 0n || typeof paused !== "boolean") return { status: "unavailable" };
  return paused ? { status: "paused", idle } : { status: "available", idle };
}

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

/** Only the V5 creator claim can include a preview allocation. */
type FeeMixSplit = { accumulationBps: number; creatorClaimBps: number } & (
  { previewBps: number; weights?: never } | { previewBps: 0; weights: StrategyWeights }
);

type FeeMixError = "FEE_MIX_INVALID" | "FEE_MIX_INCOMPLETE";

/** A draft can still be incomplete. Reject invalid entries before filling any omitted legs. */
export function parseFeeMix(value: unknown, executionVersion = 5): Result<FeeMix, "FEE_MIX_INVALID"> {
  if (!Array.isArray(value) || (executionVersion !== 5 && executionVersion !== 6)) return err("FEE_MIX_INVALID");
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
      total + bps > 10_000 ||
      (bps > 0 && feeMechanismStatus(id, executionVersion) === "unsupported")
    )
      return err("FEE_MIX_INVALID");
    seen.add(id);
    total += bps;
    mix.push({ id, bps });
  }
  return ok(mix);
}

/** Only a fully assigned mix can be reviewed. V6 binds a fixed tuple independently of selection order. */
export function feeMixSplit(mix: FeeMix, executionVersion = 5): Result<FeeMixSplit, FeeMixError> {
  const parsed = parseFeeMix(mix, executionVersion);
  if (parsed.kind === "error") return parsed;
  const entries = parsed.value;
  if (entries.reduce((sum, entry) => sum + entry.bps, 0) !== 10_000) return err("FEE_MIX_INCOMPLETE");
  const selected = new Map(entries.map(({ id, bps }) => [id, bps]));
  const accumulationBps = selected.get("acc") ?? 0;
  if (executionVersion === 6) {
    const creatorClaimBps = selected.get("creator") ?? 0;
    const weights: StrategyWeights = [accumulationBps, creatorClaimBps, selected.get("avantis") ?? 0, 0, 0];
    return ok({ accumulationBps, creatorClaimBps, previewBps: 0 as const, weights: Object.freeze(weights) });
  }
  const previewBps = 10_000 - accumulationBps - (selected.get("creator") ?? 0);
  return ok({ accumulationBps, creatorClaimBps: 10_000 - accumulationBps, previewBps });
}

/** Adds a mechanism with whatever net fee is still unassigned, or removes it and leaves its share unassigned. */
export function toggleFeeMechanism(mix: FeeMix, id: FeeMechanismId): FeeMix {
  if (mix.some((entry) => entry.id === id)) return mix.filter((entry) => entry.id !== id);
  const assigned = mix.reduce((sum, entry) => sum + entry.bps, 0);
  return [...mix, { id, bps: Math.max(0, 10_000 - assigned) }];
}

/** Display actual V6 amounts directly. Only V5 divides the creator claim among illustrative previews. */
export function feeMixAmounts(
  mix: FeeMix,
  amounts: Pick<IndexFeeQuote, "accumulation" | "creator" | "strategy">,
): Map<FeeMechanismId, bigint> {
  const result = new Map<FeeMechanismId, bigint>();
  if (amounts.strategy) {
    const { weights, avantis } = amounts.strategy;
    if (weights[0]) result.set("acc", amounts.accumulation);
    if (weights[1] || amounts.creator > 0n) result.set("creator", amounts.creator);
    if (weights[2]) result.set("avantis", avantis);
    return result;
  }
  const claim = mix.filter((entry) => entry.id !== "acc" && entry.bps > 0);
  const claimBps = BigInt(claim.reduce((sum, entry) => sum + entry.bps, 0));
  let remaining = amounts.creator;
  claim.forEach((entry, i) => {
    const share = i === claim.length - 1 ? remaining : (amounts.creator * BigInt(entry.bps)) / claimBps;
    result.set(entry.id, share);
    remaining -= share;
  });
  if (mix.some((entry) => entry.id === "acc" && entry.bps > 0)) result.set("acc", amounts.accumulation);
  return result;
}

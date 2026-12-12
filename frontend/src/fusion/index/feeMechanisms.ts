import { err, ok, type Result } from "@fusion/catalog-contracts";

/**
 * Where the net fee of a version 5 vault can go. The vault contract settles only basket accumulation and the creator
 * claim. Preview mechanisms are not connected to anything yet: their share is credited to the creator claim.
 * The tuple order is the picker's display order.
 */
export const FEE_MECHANISM_IDS = ["acc", "creator", "buyback", "revvy", "avantis", "lighter", "hyperliquid"] as const;

export type FeeMechanismId = (typeof FEE_MECHANISM_IDS)[number];
export type FeeMechanismStatus = "live" | "preview";

export const FEE_MECHANISM_STATUS: Record<FeeMechanismId, FeeMechanismStatus> = {
  acc: "live",
  creator: "live",
  buyback: "preview",
  revvy: "preview",
  avantis: "preview",
  lighter: "preview",
  hyperliquid: "preview",
};

/** One selected mechanism and its share of the net fee, in basis points. Order is the creator's selection order. */
export interface FeeMixEntry { id: FeeMechanismId; bps: number }
export type FeeMix = readonly FeeMixEntry[];

export const DEFAULT_FEE_MIX: FeeMix = [{ id: "acc", bps: 7_000 }, { id: "creator", bps: 3_000 }];

export const isFeeMechanismId = (value: unknown): value is FeeMechanismId =>
  FEE_MECHANISM_IDS.some(id => id === value);

/** What the vault contract is given, and how much of the creator claim the creator assigned to preview mechanisms. */
export interface FeeMixSplit { accumulationBps: number; creatorClaimBps: number; previewBps: number }

export type FeeMixError = "FEE_MIX_INVALID" | "FEE_MIX_INCOMPLETE";

/** Validates a mix and maps it to the two destinations the contract settles. Every net-fee basis point must be assigned. */
export function feeMixSplit(mix: FeeMix): Result<FeeMixSplit, FeeMixError> {
  const seen = new Set<FeeMechanismId>();
  let total = 0;
  let accumulationBps = 0;
  let previewBps = 0;
  for (const entry of mix) {
    if (!isFeeMechanismId(entry.id) || seen.has(entry.id) || !Number.isInteger(entry.bps) || entry.bps < 0 || entry.bps > 10_000)
      return err("FEE_MIX_INVALID");
    seen.add(entry.id);
    total += entry.bps;
    if (entry.id === "acc") accumulationBps = entry.bps;
    else if (FEE_MECHANISM_STATUS[entry.id] === "preview") previewBps += entry.bps;
  }
  if (total > 10_000) return err("FEE_MIX_INVALID");
  if (total < 10_000) return err("FEE_MIX_INCOMPLETE");
  return ok({ accumulationBps, creatorClaimBps: 10_000 - accumulationBps, previewBps });
}

/** Adds a mechanism with whatever net fee is still unassigned, or removes it and leaves its share unassigned. */
export function toggleFeeMechanism(mix: FeeMix, id: FeeMechanismId): FeeMix {
  if (mix.some(entry => entry.id === id)) return mix.filter(entry => entry.id !== id);
  const assigned = mix.reduce((sum, entry) => sum + entry.bps, 0);
  return [...mix, { id, bps: Math.max(0, 10_000 - assigned) }];
}

/**
 * Divides illustrative fee amounts by mechanism. Accumulation is the contract's own amount; the creator claim is
 * shared between the creator and preview mechanisms by weight, and the last of them takes the rounding remainder.
 */
export function feeMixAmounts(mix: FeeMix, amounts: { accumulation: bigint; creator: bigint }): Map<FeeMechanismId, bigint> {
  const result = new Map<FeeMechanismId, bigint>();
  const claim = mix.filter(entry => entry.id !== "acc" && entry.bps > 0);
  const claimBps = BigInt(claim.reduce((sum, entry) => sum + entry.bps, 0));
  let remaining = amounts.creator;
  claim.forEach((entry, i) => {
    const share = i === claim.length - 1 ? remaining : (amounts.creator * BigInt(entry.bps)) / claimBps;
    result.set(entry.id, share);
    remaining -= share;
  });
  if (mix.some(entry => entry.id === "acc" && entry.bps > 0)) result.set("acc", amounts.accumulation);
  return result;
}

/** Restores a draft mix from untrusted storage. A mix still being filled is kept; a malformed one yields none. */
export function parseFeeMix(value: unknown): FeeMix | undefined {
  if (!Array.isArray(value)) return undefined;
  const mix: FeeMixEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined;
    const id: unknown = "id" in item ? item.id : undefined;
    const bps: unknown = "bps" in item ? item.bps : undefined;
    if (!isFeeMechanismId(id) || typeof bps !== "number") return undefined;
    mix.push({ id, bps });
  }
  const split = feeMixSplit(mix);
  return split.kind === "error" && split.error === "FEE_MIX_INVALID" ? undefined : mix;
}

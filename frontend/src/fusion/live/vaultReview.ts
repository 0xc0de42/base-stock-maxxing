import type { IndexFeeQuote, IndexQuote } from "../index/types";
import type { Address, BlockRef } from "./types";
import { hashValue } from "./units";

/** Calldata commits the limits. These additional terms let a reload verify the exact reviewed economics. */
export interface VaultReview {
  kind: "create" | "deposit" | "redeem";
  target: Address;
  maxUsdc: bigint;
  gross: bigint;
  shares: bigint;
  childTotal: bigint;
  assetsHash: string;
  feesHash: string;
  quoteBlock: BlockRef;
  /** Absent only for records persisted before per-vault verification. */
  settlement?: { version: 1; hash: string };
}

export function childCommitment(
  vault: Address,
  shares: bigint,
  cash: bigint,
  fees: IndexFeeQuote,
  assets: Address[],
  amounts: bigint[],
): string {
  return hashValue([vault.toLowerCase(), shares, cash, fees, assets.map((asset) => asset.toLowerCase()), amounts]);
}

export function vaultReview(q: IndexQuote): VaultReview {
  if (q.kind === "redeemInKind" || !q.fees || !q.binding.scope || !q.binding.manifestHash)
    throw new Error("Missing vault fee review. Prepare the quote again.");
  return {
    kind: q.kind,
    target: q.to,
    maxUsdc: q.maxUsdc,
    gross: q.fees.gross,
    shares: q.shares,
    childTotal: q.nestedFees?.childTotal ?? 0n,
    feesHash: hashValue(q.fees),
    quoteBlock: q.binding.block,
    ...(q.settlement && {
      settlement: {
        version: 1 as const,
        hash: hashValue([
          q.settlement.cash,
          q.settlement.children.map((child) =>
            childCommitment(
              child.vault,
              child.shares,
              child.cash,
              child.fees,
              child.rows.map((row) => row.token.address),
              child.rows.map((row) => row.amount),
            ),
          ),
        ]),
      },
    }),
    assetsHash: hashValue([q.rows.map((row) => row.token.address.toLowerCase()), q.rows.map((row) => row.amount)]),
  };
}

import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { SpotRatio } from "../live/valuation";
import type { IndexQuote } from "./types";

export interface BasketLeg {
  row: IndexQuote["rows"][number];
  weight: bigint;
  ratio: SpotRatio;
}

export type SizingFailure = { code: "ZERO_QUANTITY" | "WEIGHT_DRIFT"; message: string };

/** Compare backing at the original spot prices. Trading costs and child fees are separate from weights. */
export function checkBasketWeights(legs: readonly BasketLeg[]): Result<void, SizingFailure> {
  if (legs.some(({ row }) => row.amount <= 0n))
    return err({ code: "ZERO_QUANTITY", message: "Deposit is too small for one of the basket assets." });

  // Use a common denominator for the (at most ten) rational values to avoid rounding twice.
  const denominator = legs.reduce((product, { ratio }) => product * ratio.numerator, 1n);
  const values = legs.map(({ row, ratio }) => row.amount * ratio.denominator * (denominator / ratio.numerator));
  const total = values.reduce((sum, value) => sum + value, 0n);
  for (const [i, value] of values.entries()) {
    const difference = value * 10_000n - total * legs[i].weight;
    // The wizard specifies weights to one basis point.
    if (difference > total || difference < -total)
      return err({ code: "WEIGHT_DRIFT", message: "Rounding would change the selected basket weights." });
  }
  return ok(undefined);
}

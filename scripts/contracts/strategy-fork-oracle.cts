import assert from "node:assert/strict";

/** Independent test oracle for validated fee configurations, in raw USDC units.
 * Weights keep the legacy V6 five-slot shape; slots 3 and 4 are reserved and must be zero.
 * The final nonzero leg absorbs dust. Closeout redirects the basket leg only. */
export function feeOracle(gross: bigint, rate: bigint, weights: readonly bigint[], finalExit = false) {
  assert(gross >= 0n && rate >= 1_000_000n && rate <= 10_000_000n);
  assert(weights.length === 5 && weights.every(weight => weight >= 0n));
  assert(weights[3] === 0n && weights[4] === 0n, "Reserved strategy weights must be zero");
  assert.equal(weights.reduce((a, b) => a + b), 10_000n);
  const totalFee = (gross * rate + 99_999_999n) / 100_000_000n;
  // Clamp ten times the protocol rate to avoid truncating fractional rates.
  const protocolTimesTen = rate < 5_000_000n ? 5_000_000n : rate;
  const protocol = totalFee * protocolTimesTen / (10n * rate);
  const remainder = totalFee - protocol;
  const [basketWeight, creatorWeight, avantisWeight] = weights;
  const denominator = 10_000n - basketWeight;
  const pool = remainder * denominator / 10_000n;
  const retained = remainder - pool;
  const creator = avantisWeight === 0n ? pool : pool * creatorWeight / denominator;
  const avantis = pool - creator;
  return {
    totalFee, protocol, basket: finalExit ? 0n : retained,
    creator: creator + (finalExit ? retained : 0n), avantis,
  };
}

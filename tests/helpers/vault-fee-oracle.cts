import assert from "node:assert/strict";

/** Independent raw USDC calculation. The basket keeps rounding dust until final exit. */
export function feeOracle(gross: bigint, rate: bigint, weights: readonly bigint[], finalExit = false) {
  assert(gross >= 0n && rate >= 1_000_000n && rate <= 10_000_000n);
  assert(weights.length === 2 && weights.every(weight => weight >= 0n));
  assert.equal(weights[0] + weights[1], 10_000n);
  const totalFee = (gross * rate + 99_999_999n) / 100_000_000n;
  const protocolTimesTen = rate < 5_000_000n ? 5_000_000n : rate;
  const protocol = totalFee * protocolTimesTen / (10n * rate);
  const remainder = totalFee - protocol;
  const creator = finalExit ? remainder : remainder * weights[1] / 10_000n;
  return { totalFee, protocol, basket: remainder - creator, creator };
}

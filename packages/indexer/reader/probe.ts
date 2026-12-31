/** Floor the raw token quantity once, after composing all pool ratios.
 * A zero or oversized exact-output request cannot qualify an asset. */
export function probeAmount(tokens: bigint, usdc: bigint): bigint {
  if (tokens <= 0n || usdc <= 0n) return 0n;
  const quantity = (1_000_000n * tokens) / usdc;
  return quantity < 1n << 127n ? quantity : 0n;
}

import type { Address, BlockRef, LiveMarket } from "./types";
import type { SpotValuation } from "./valuation";

// A root can look through four registered parent -> child edges.
export const MAX_BACKING_DEPTH = 4;

/** Resolve only markets verified by LiveBackend.load in this snapshot. Registry event
 * candidates that failed verification still suppress a fallback to the share pool. */
export function resolveRegisteredBacking(
  markets: LiveMarket[],
  block: BlockRef,
  settlement: Address,
  registryTokens: ReadonlySet<string>,
): void {
  const verified = new Map(markets.map((market) => [market.token.address.toLowerCase(), market]));
  const cache = new Map<string, SpotValuation>();
  const path = new Set<string>();

  function resolve(market: LiveMarket, remaining: number): SpotValuation | undefined {
    const direct = market.valuation;
    if (!direct || direct.block.hash !== block.hash || direct.block.number !== block.number) return undefined;
    if (direct.basis === "unavailable") return direct;
    const token = market.token.address.toLowerCase();
    if (path.has(token)) return undefined;
    const key = token + ":" + remaining;
    const cached = cache.get(key);
    if (cached) return cached;

    let nested = false;
    path.add(token);
    const assetValuesQuote = market.assets.map((asset, i) => {
      const address = asset.address.toLowerCase();
      if (address === settlement.toLowerCase() || !registryTokens.has(address)) return direct.assetValuesQuote[i];
      nested = true;
      const child = verified.get(address);
      if (!child || child.outstanding <= 0n || remaining === 0) return undefined;
      const backing = resolve(child, remaining - 1)?.backingQuote;
      if (backing === undefined || backing <= 0n) return undefined;
      // Both share amounts are raw units. Using the full backing avoids rounding
      // the child's per-whole-share NAV to zero before valuing a large holding.
      return (market.collateral[i] * backing) / child.outstanding;
    });
    path.delete(token);
    if (!nested) return direct;

    let backingQuote: bigint | undefined = direct.strategyCashQuote;
    for (const value of assetValuesQuote) {
      if (value === undefined) {
        backingQuote = undefined;
        break;
      }
      backingQuote += value;
    }
    const navQuote =
      backingQuote !== undefined && market.outstanding > 0n
        ? (backingQuote * 10n ** BigInt(market.token.decimals)) / market.outstanding
        : undefined;
    const mark: SpotValuation = { ...direct, basis: "recursive-backing", assetValuesQuote, backingQuote, navQuote };
    if (backingQuote === undefined)
      mark.warnings = [
        ...direct.warnings,
        {
          code: "INCOMPLETE_BACKING",
          message:
            "Backing requires complete constituent values and a verified, acyclic Fusion basket within four nested levels.",
        },
      ];
    // An incomplete mark can contain a path-specific cycle cutoff in one of its rows.
    if (backingQuote !== undefined) cache.set(key, mark);
    return mark;
  }

  // Resolve every root against the original direct marks, regardless of registry ordering.
  const resolved = markets.map((market) => resolve(market, MAX_BACKING_DEPTH));
  markets.forEach((market, i) => {
    market.valuation = resolved[i];
  });
}

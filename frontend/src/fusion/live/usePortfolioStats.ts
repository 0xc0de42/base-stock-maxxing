"use client";
import type { LiveBackend } from "./backend";
import type { LiveSnapshot } from "./types";
import { useMarketStats } from "./useMarketStats";

/** Marks for every registered portfolio, starting with the visitor's last fill and any explicitly requested token. */
export function usePortfolioStats(
  backend: LiveBackend | undefined,
  snapshot: LiveSnapshot | undefined,
  lastFill?: { token: string; block: number },
  extraTokens: string[] = [],
) {
  const registered = snapshot?.markets.map((market) => market.token.address) ?? [];
  const tokens = [...(lastFill ? [lastFill.token] : []), ...extraTokens, ...registered];
  return useMarketStats(
    backend,
    snapshot,
    tokens,
    tokens.length,
    lastFill && snapshot && snapshot.block.number >= lastFill.block ? lastFill.block : undefined,
  );
}

"use client";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { LiveBackend } from "./live/backend";
import type { LiveSnapshot } from "./live/types";
import type { MarketStats } from "./live/marketStats";
import { useMarketStats } from "./live/useMarketStats";
import type { AssetInfo } from "./core";
import { catalogStore } from "./catalog/client";
import { CATALOG_SOURCES, fullDayChange, type CatalogFeed, type CatalogSource } from "./catalog/types";

export const CLANKER_PAGE_SIZE = 50;
export const CLANKER_BUFFER_SIZE = 50;
export type ClankerFeed = "trending" | "deployed-at";
/** Kept for older hosts; catalog loading must never gate the application. */
export async function preloadClankerAssets() { /* Each mounted catalog loads independently. */ }

export function withMarketStats(asset: AssetInfo, mark?: MarketStats, unit?: string): AssetInfo {
  return { ...asset, price: mark?.price, marketCap: mark?.supplyValue, change: mark?.changes?.[3] ?? asset.catalogMetrics?.changes?.[3] ?? 0,
    statsUnit: unit, statsBlock: mark?.blockNumber,
    trending: { ...asset.trending, volume: mark?.volume, changes: mark?.changes, liquidity: undefined } };
}

export function useAssets(query: string, feed: CatalogFeed = "recent", sources: CatalogSource[] = [...CATALOG_SOURCES],
  backend?: LiveBackend, snapshot?: LiveSnapshot, count = CLANKER_PAGE_SIZE, lastFill?: { token: string; block: number }, extraTokens: string[] = []) {
  const search = query.trim(), sourceKey = [...new Set(sources)].join(",");
  const store = useMemo(() => catalogStore(search, feed, sourceKey ? sourceKey.split(",") as CatalogSource[] : []), [search, feed, sourceKey]);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  useEffect(() => {
    const timer = setTimeout(() => { void store.start(); void store.refreshExpired(); }, search ? 250 : 0);
    const refresh = () => { if (document.visibilityState === "visible") void store.refreshExpired(); };
    const interval = setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { clearTimeout(timer); clearInterval(interval); document.removeEventListener("visibilitychange", refresh); };
  }, [store, search]);
  const registered = snapshot?.markets.map(market => market.token.address) ?? [];
  const tokens = [...(lastFill ? [lastFill.token] : []), ...extraTokens, ...registered, ...state.assets.map(asset => asset.address)];
  const stats = useMarketStats(backend, snapshot, tokens, count + registered.length + extraTokens.length + (lastFill ? 1 : 0),
    lastFill && snapshot && snapshot.block.number >= lastFill.block ? lastFill.block : undefined);
  const assets = useMemo(() => Object.fromEntries(state.assets.map(original => {
    // Base candidates can be inspected on an explicitly configured local Base
    // fork. This projects identity only; capability remains unverified there.
    const asset = snapshot?.chainId === 31337 ? { ...original, chainId: 31337, catalogChainId: 8453 } : original;
    return [asset.address.toLowerCase(), backend ? withMarketStats(asset, stats[asset.address.toLowerCase()], snapshot?.quote.symbol) : asset];
  })), [state.assets, backend, stats, snapshot?.quote.symbol, snapshot?.chainId]);
  return { assets, stats, visible: state.assets.map(asset => asset.address.toLowerCase()),
    statuses: state.statuses, loading: state.loading || state.statuses.some(source => !source.observedAt && !source.error),
    error: state.statuses.filter(source => source.error).map(source => `${source.source}: ${source.error}`).join(" "),
    incomplete: state.statuses.some(source => source.incomplete || source.stale || source.error),
    hasMore: state.hasMore, loadMore: () => { void store.more(); }, retry: (source?: CatalogSource) => { void store.refresh(source); } };
}

/** Compatibility wrapper for consumers intentionally requesting only Clanker. */
export function useClankerAssets(query: string, feed: ClankerFeed = "deployed-at", backend?: LiveBackend,
  snapshot?: LiveSnapshot, count = CLANKER_PAGE_SIZE, lastFill?: { token: string; block: number }, extraTokens: string[] = []) {
  return useAssets(query, feed === "trending" ? "trending" : "recent", ["clanker"], backend, snapshot, count, lastFill, extraTokens);
}
export { fullDayChange };

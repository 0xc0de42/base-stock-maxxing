"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { rememberClankerLaunchHints } from "./live/venues/clanker-launch-hints";
import type { LiveBackend } from "./live/backend";
import type { LiveSnapshot } from "./live/types";
import type { MarketStats } from "./live/marketStats";
import { useMarketStats } from "./live/useMarketStats";
import type { AssetInfo } from "./core";
import type { ClankerAssetPage, ClankerIndexedAsset } from "./live/venues/clanker-index";

export type ClankerFeed = "trending" | "deployed-at";
export const CLANKER_PAGE_SIZE = 50;
export const CLANKER_BUFFER_SIZE = 100;
type Catalog = { feed: ClankerFeed; rows: ClankerIndexedAsset[]; cursor: string | null; started: boolean; pending?: Promise<void>; seen: Set<string> };
const INITIAL_TARGET = CLANKER_PAGE_SIZE + CLANKER_BUFFER_SIZE;
const catalogs = new Map<string, { until: number; value: Catalog }>();
function catalogFor(query: string, feed: ClankerFeed) {
  const key = JSON.stringify([feed, query]);
  const cached = catalogs.get(key);
  if (cached && cached.until > Date.now()) return cached.value;
  const value: Catalog = { feed, rows: [], cursor: null, started: false, seen: new Set() };
  if (catalogs.size >= 20) catalogs.delete(catalogs.keys().next().value!);
  catalogs.set(key, { until: Date.now() + 60_000, value });
  return value;
}
async function fill(catalog: Catalog, query: string, target: number, active: () => boolean = () => true) {
  while (active() && catalog.rows.length < target && (!catalog.started || catalog.cursor)) {
    if (catalog.pending) { await catalog.pending; continue; }
    catalog.pending = (async () => {
      const params = new URLSearchParams({ q: query, sortBy: catalog.feed, limit: String(Math.min(20, target - catalog.rows.length)) });
      if (catalog.cursor) params.set("cursor", catalog.cursor);
      const response = await fetch(`/api/assets?${params}`, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error("Clanker assets could not be loaded. Please retry.");
      const result: ClankerAssetPage = await response.json();
      rememberClankerLaunchHints(result.assets);
      // Commit rows and cursor together so a failed page can be retried in full.
      if (result.nextCursor && (result.nextCursor === catalog.cursor || catalog.seen.has(result.nextCursor))) {
        throw new Error("Clanker repeated a pagination cursor. Please retry shortly.");
      }
      const rows = new Map(catalog.rows.map(row => [row.token.toLowerCase(), row]));
      result.assets.forEach(row => rows.set(row.token.toLowerCase(), row));
      if (catalog.cursor) catalog.seen.add(catalog.cursor);
      catalog.rows = [...rows.values()];
      // Ranking changes may produce duplicate-only pages. Follow fresh cursors
      // instead of treating duplicates as the end of the feed.
      catalog.cursor = result.nextCursor;
      catalog.started = true;
    })();
    try { await catalog.pending; } finally { catalog.pending = undefined; }
  }
}
export async function preloadClankerAssets() {
  // All and Clanckr share one recent catalog; Trending has its own catalog.
  const results = await Promise.allSettled(["deployed-at", "trending"].map(feed => fill(catalogFor("", feed as ClankerFeed), "", INITIAL_TARGET)));
  const failed = results.find(result => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

export function withMarketStats(asset: AssetInfo, mark?: MarketStats): AssetInfo {
  return { ...asset, price: mark?.price, marketCap: mark?.supplyValue, change: mark?.change ?? 0,
    trending: { ...asset.trending, volume: mark?.volume, changes: mark?.changes, liquidity: undefined } };
}

export function useClankerAssets(query: string, feed: ClankerFeed = "deployed-at",
  backend?: LiveBackend, snapshot?: LiveSnapshot, count = CLANKER_PAGE_SIZE, lastFill?: { token: string; block: number }, extraTokens: string[] = []) {
  const search = query.trim();
  const q = JSON.stringify([feed, search]);
  const [session, setSession] = useState(() => ({ q, catalog: catalogFor(search, feed), count: CLANKER_PAGE_SIZE }));
  // Switch query sessions during render so stale results never appear under a new search.
  if (session.q !== q) setSession({ q, catalog: catalogFor(search, feed), count: CLANKER_PAGE_SIZE });
  const [assets, setAssets] = useState<Record<string, AssetInfo>>({});
  const [result, setResult] = useState({ q: "", keys: [] as string[], more: false, ready: false });
  const [failure, setFailure] = useState({ q: "", message: "" });
  const [revision, setRevision] = useState(0);
  const [fetching, setFetching] = useState(true);
  const advancing = useRef(false);
  useEffect(() => {
    let active = true;
    setFetching(true);
    setFailure({ q, message: "" });
    const timer = setTimeout(async () => {
      try {
        if (search && !search.startsWith("0x") && !search.startsWith("@") && (search.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 2) throw new Error("Enter at least two letters or digits to search Clanker tokens.");
        await fill(session.catalog, search, session.count + CLANKER_BUFFER_SIZE, () => active);
      } catch (error) {
        if (active) setFailure({ q, message: error instanceof Error ? error.message : "Unable to load assets." });
      } finally {
        if (active) {
          const entries = session.catalog.rows.map(asset => [asset.token.toLowerCase(), {
            address: asset.token, symbol: asset.symbol ?? asset.token.slice(0, 10), name: asset.name ?? asset.symbol ?? asset.token,
            version: asset.version, nameKey: "", group: "graduate", pool: null, change: 0, source: "clanker-public-index",
            logoURI: asset.imageURL ?? undefined,
            trending: { creator: asset.creator, createdAt: asset.createdAt, pair: asset.pair },
          } satisfies AssetInfo] as const);
          setAssets(previous => ({ ...previous, ...Object.fromEntries(entries) }));
          setResult({ q, keys: entries.map(([key]) => key), more: !!session.catalog.cursor, ready: session.catalog.started });
          setFetching(false);
          advancing.current = false;
        }
      }
    }, search ? 300 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [session, q, revision]);
  const current = result.q === q, error = failure.q === q ? failure.message : "";
  const visible = current ? result.keys : [];
  const registered = snapshot?.markets.map(m => m.token.address) ?? [];
  const tokens = [...(lastFill ? [lastFill.token] : []), ...extraTokens, ...registered, ...visible];
  const stats = useMarketStats(backend, snapshot, tokens, count + registered.length + extraTokens.length + (lastFill ? 1 : 0),
    lastFill && snapshot && snapshot.block.number >= lastFill.block ? lastFill.block : undefined);
  const priced = useMemo(() => {
    if (!backend) return assets;
    return Object.fromEntries(Object.entries(assets).map(([key, asset]) => [key, withMarketStats(asset, stats[key])]));
  }, [backend, assets, stats]);
  return { assets: priced, stats, visible, error,
    loading: !error && (fetching || !current || !result.ready),
    hasMore: current && result.more,
    loadMore: () => {
      if (advancing.current || fetching || error || !current || !result.more) return;
      advancing.current = true;
      setFetching(true);
      setSession(previous => ({ ...previous, count: Math.max(previous.count, result.keys.length - CLANKER_BUFFER_SIZE) + CLANKER_PAGE_SIZE }));
    },
    retry: () => setRevision(value => value + 1) };
}

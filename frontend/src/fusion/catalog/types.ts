import type { AssetInfo } from "../core";

export const CATALOG_SOURCES = ["clanker", "bankr", "stocks"] as const;
export type CatalogSource = typeof CATALOG_SOURCES[number];
export type CatalogFeed = "recent" | "trending";
export interface CatalogPage {
  source: CatalogSource;
  chainId: 8453;
  assets: AssetInfo[];
  nextCursor: string | null;
  incomplete: boolean;
  observedAt: number;
  coverage: string;
}
export interface CatalogStatus {
  source: CatalogSource;
  loading: boolean;
  error?: string;
  stale: boolean;
  incomplete: boolean;
  hasMore: boolean;
  observedAt?: number;
  coverage?: string;
  count: number;
}
export const SOURCE_NAMES: Record<CatalogSource, string> = { clanker: "Clanker", bankr: "Bankr", stocks: "Stocks" };

export const TRENDING_COVERAGE = "Blended discovery across Clanker, Bankr, Stocks and Fusion: Clanker's ranked feed, newest Bankr launches and stock components are interleaved. Provider ranks are not comparable; operator candidates and registry-only Fusion portfolios are unranked additions. Use the volume sort to order loaded rows with reported USD data. This is not a market-wide ranking.";

/** Lowercase addresses are local map keys only after the chain is pinned. */
export function assetId(asset: Pick<AssetInfo, "address" | "chainId">): string {
  return `${asset.chainId ?? 8453}:${asset.address.toLowerCase()}`;
}

/** Registry fields retain authority; optional catalog fields only enrich them. */
export function mergeAsset(a: AssetInfo, b: AssetInfo): AssetInfo {
  if (assetId(a) !== assetId(b)) throw new Error("Cannot merge assets from different chains or addresses");
  const registry = b.fusionRegistration ? b : a.fusionRegistration ? a : undefined;
  const reportedVenue = a.launchVenue && b.launchVenue && a.launchVenue !== b.launchVenue
    ? undefined : b.launchVenue ?? a.launchVenue;
  const metrics = !a.catalogMetrics ? b.catalogMetrics : !b.catalogMetrics ? a.catalogMetrics
    : a.catalogMetrics.observedAt >= b.catalogMetrics.observedAt ? a.catalogMetrics : b.catalogMetrics;
  return { ...a, ...b, ...(registry ? { address: registry.address, symbol: registry.symbol, name: registry.name,
    fusionRegistration: registry.fusionRegistration, launchVenue: registry.launchVenue, source: "fusion-registry" as const } : {}),
    logoURI: b.logoURI ?? a.logoURI, version: b.version ?? a.version,
    launchVenue: registry?.launchVenue ?? reportedVenue,
    category: a.category === "stock" || b.category === "stock" ? "stock" : b.category ?? a.category,
    group: a.category === "stock" || b.category === "stock" ? "stock" : b.group,
    sources: [...new Set([...(a.sources ?? []), ...(b.sources ?? [])])],
    trending: { ...a.trending, ...Object.fromEntries(Object.entries(b.trending ?? {}).filter(([, value]) => value !== undefined && value !== null)) },
    catalogMetrics: metrics, capability: registry?.capability ?? b.capability ?? a.capability };
}

/** A fair interleave, not a comparison of unrelated providers' proprietary scores. */
export function mergeCatalogRows(groups: AssetInfo[][], interleave = false): AssetInfo[] {
  const inputs: AssetInfo[] = [];
  if (interleave) {
    for (let i = 0; i < Math.max(0, ...groups.map(rows => rows.length)); i++) {
      for (const rows of groups) if (rows[i]) inputs.push(rows[i]);
    }
  } else groups.forEach(rows => inputs.push(...rows));
  const map = new Map<string, AssetInfo>();
  for (const asset of inputs) {
    const key = assetId(asset), previous = map.get(key);
    map.set(key, previous ? mergeAsset(previous, asset) : asset);
  }
  return [...map.values()];
}

export function matchesAsset(asset: AssetInfo, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || [asset.address, asset.symbol, asset.name, asset.category, asset.trending?.creator]
    .some(value => value?.toLowerCase().includes(needle));
}

/** A true 24h observation only; an unknown interval never becomes a flat return. */
export function fullDayChange(asset: AssetInfo, now = Date.now()): number | undefined {
  const mark = asset.catalogMetrics;
  const fresh = !asset.statsUnit && mark && mark.observedAt <= now + 60_000 && now - mark.observedAt <= 120_000 &&
    (mark.marketUpdatedAt === undefined || (mark.marketUpdatedAt <= now + 60_000 && now - mark.marketUpdatedAt <= 20 * 60_000));
  const value = asset.trending?.changes?.[3] ?? (fresh ? mark.changes?.[3] : undefined);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

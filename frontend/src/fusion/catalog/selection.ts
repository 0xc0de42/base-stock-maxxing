import type { AssetInfo } from "../core";
import { fullDayChange, matchesAsset, mergeCatalogRows, type CatalogSource } from "./types";

export type PickerScope = "all" | "selected" | "clanker" | "bankr" | "stocks" | "trending" | "fusion";
// Dedicated Bankr browsing is hidden. Existing positions, combined feeds and selected assets stay readable.
type VisibleScope = Exclude<PickerScope, "bankr">;
export const UNIFIED_PICK_SCOPES = ["all", "selected", "trending", "clanker", "stocks", "fusion"] as const satisfies readonly VisibleScope[];
export const LEGACY_PICK_SCOPES = ["all", "selected", "clanker", "stocks", "trending", "fusion"] as const satisfies readonly VisibleScope[];

export function sourcesForScope(scope: PickerScope): CatalogSource[] {
  if (scope === "selected" || scope === "fusion") return [];
  if (scope === "all" || scope === "trending") return ["clanker", "bankr", "stocks"];
  return [scope];
}
export function freshCatalogMetrics(asset: AssetInfo, now = Date.now()) {
  const mark = asset.catalogMetrics;
  if (asset.statsUnit || !mark || mark.observedAt > now + 60_000 || now - mark.observedAt > 120_000 ||
    (mark.marketUpdatedAt !== undefined && (mark.marketUpdatedAt > now + 60_000 || now - mark.marketUpdatedAt > 20 * 60_000))) return undefined;
  return mark;
}
export function pickerRows(scope: PickerScope, catalog: AssetInfo[], registry: AssetInfo[], selected: AssetInfo[], query: string,
  filters: { groups: string[]; minCap: number; gainers: boolean; eligibleOnly: boolean }, now = Date.now()): AssetInfo[] {
  const rows = scope === "selected" ? mergeCatalogRows([selected])
    : scope === "fusion" ? mergeCatalogRows([registry])
    : scope === "trending" ? mergeCatalogRows([catalog, registry]) : mergeCatalogRows([registry, catalog]);
  return rows.filter(asset => (scope !== "clanker" || asset.launchVenue === "clanker" || asset.sources?.includes("clanker")) &&
    (scope !== "bankr" || asset.launchVenue === "bankr" || asset.sources?.includes("bankr")) &&
    (scope !== "stocks" || asset.category === "stock") && matchesAsset(asset, query) &&
    (!filters.groups.length || filters.groups.includes(asset.group)) &&
    (!filters.eligibleOnly || asset.capability?.inKind === "available" || asset.capability?.quote === "available") &&
    (!filters.minCap || ((asset.statsUnit ? asset.marketCap : freshCatalogMetrics(asset, now)?.supplyValueUsd) ?? -1) >= filters.minCap) &&
    (!filters.gainers || (fullDayChange(asset, now) ?? -Infinity) > 0));
}

export type AssetSortKey = "token" | "creator" | "created" | "1h" | "4h" | "12h" | "24h" | "volume" | "mcap";
export type AssetSort = { key: AssetSortKey; dir: "asc" | "desc" } | null;
function sortValue(asset: AssetInfo, key: AssetSortKey, now: number): string | number | null {
  const mark = freshCatalogMetrics(asset, now);
  if (key === "token") return asset.symbol.toLowerCase();
  if (key === "creator") return asset.trending?.creator?.toLowerCase() ?? null;
  if (key === "created") { const value = Date.parse(asset.trending?.createdAt ?? ""); return Number.isFinite(value) ? value : null; }
  if (key === "volume") return (asset.statsUnit ? asset.trending?.volume : mark?.volume24hUsd) ?? null;
  if (key === "mcap") return (asset.statsUnit ? asset.marketCap : mark?.supplyValueUsd) ?? null;
  const at = { "1h": 0, "4h": 1, "12h": 2, "24h": 3 }[key];
  return asset.trending?.changes?.[at] ?? mark?.changes?.[at] ?? null;
}
/** Sort the complete loaded candidate set before taking a visible page. */
export function sortAssetRows(assets: AssetInfo[], sort: AssetSort, now = Date.now()): AssetInfo[] {
  if (!sort) return assets;
  return assets.map((asset, index) => ({ asset, index, value: sortValue(asset, sort.key, now) })).sort((a, b) => {
    if (a.value == null || b.value == null) return a.value == null && b.value == null ? a.index - b.index : a.value == null ? 1 : -1;
    const diff = typeof a.value === "number" && typeof b.value === "number" ? a.value - b.value : String(a.value).localeCompare(String(b.value));
    return diff ? diff * (sort.dir === "asc" ? 1 : -1) : a.index - b.index;
  }).map(row => row.asset);
}

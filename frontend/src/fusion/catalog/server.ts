import type { AssetInfo } from "../core";
import { searchClankerAssets } from "../live/venues/clanker-index";
import { searchBankrAssets, searchStockAssets } from "../live/venues/bankr-index";
import type { CatalogFeed, CatalogPage, CatalogSource } from "./types";

export async function searchCatalog(source: CatalogSource, query: string, options: { cursor?: string; limit?: number; feed?: CatalogFeed }): Promise<CatalogPage> {
  if (source === "bankr") return searchBankrAssets(query, options);
  if (source === "stocks") return searchStockAssets(query, options);
  const page = await searchClankerAssets(query, { cursor: options.cursor, limit: options.limit,
    trending: options.feed === "trending", recent: options.feed !== "trending" });
  const assets: AssetInfo[] = page.assets.map(row => ({ address: row.token, chainId: 8453, symbol: row.symbol || row.token.slice(0, 10), name: row.name ?? undefined,
    nameKey: "", group: "graduate", category: "crypto", pool: null, change: 0, source: "clanker-public-index", sources: ["clanker"], launchVenue: "clanker", version: row.version,
    logoURI: row.imageURL ?? undefined, trending: { creator: row.creator, createdAt: row.createdAt, pair: row.pair },
    catalogMetrics: { source: "clanker", observedAt: row.observedAt, marketUpdatedAt: row.marketUpdatedAt ?? undefined, priceUsd: row.priceUsd ?? undefined,
      supplyValueUsd: row.marketCapUsd ?? undefined, volume24hUsd: row.volume24hUsd ?? undefined, changes: row.changes },
    capability: { inKind: "unknown", quote: "unknown", reason: "Catalog candidate. Fusion admission, route and exact transfers require on-chain review." },
    catalogNote: "Clanker public metadata; origin and transaction capability are verified separately before launch." }));
  return { source, chainId: 8453, assets, nextCursor: page.nextCursor, incomplete: page.incomplete, observedAt: Date.now(),
    coverage: options.feed === "trending" ? "Clanker's Base trending feed. Ranking belongs to Clanker; metadata is not transaction authority."
      : "Clanker's Base launch catalog, newest first. Metadata is not transaction authority." };
}

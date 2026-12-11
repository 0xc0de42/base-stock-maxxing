import { err, none, ok, some, type CatalogReadError, type Result } from "@fusion/catalog-contracts";
import type { AssetInfo } from "../core";
import { searchClankerAssets } from "../live/venues/clanker-index";
import { searchBankrAssets } from "../live/venues/bankr-index";
import { createCatalogProxy } from "./backend-proxy";
import { catalogRowToAsset } from "./projection";
import { createCatalogClient } from "./snapshot-client";
import type { CatalogFeed, CatalogPage, CatalogSource } from "./types";

interface SearchOptions { request: Request; cursor?: string; limit: number; feed: CatalogFeed }
type SearchResult = Result<CatalogPage, CatalogReadError>;

/** Retain the legacy page shape while delegating stock search and continuation to the catalog backend. */
async function searchStockAssets(query: string, { request, cursor, limit, feed }: SearchOptions): Promise<SearchResult> {
  const proxy = createCatalogProxy("/api/v1/assets");
  const client = createCatalogClient((input, init) => proxy(new Request(new URL(String(input), request.url), init)));
  const result = await client.read({ search: query.trim(), sources: ["stocks"], pageSize: limit,
    sort: feed === "trending" ? "interleaved-discovery" : "newest", cursor: cursor ? some(cursor) : none() }, request.signal);
  if (result.kind === "error") return result;
  const { page } = result.value;
  const coverage = page.sources[0];
  if (coverage?.status !== "complete" || page.rows.some(row => row.identity.chainId !== 8453)) {
    return err({ code: "INVALID_CONTRACT", issues: [{ path: "page", message: "Expected a Base stock catalog page" }] });
  }
  const assets = page.rows.map((row): AssetInfo => {
    const { catalogRow, ...asset } = catalogRowToAsset(row);
    return { ...asset, source: "stock-catalog", catalogNote: "Stock classification alone grants no trading or Fusion eligibility." };
  });
  return ok({ source: "stocks", chainId: 8453, assets, observedAt: coverage.fetchedAtMs,
    nextCursor: page.nextCursor.kind === "some" ? page.nextCursor.value : null,
    incomplete: page.freshness.status === "cached", coverage: "Coinbase cStocks on Base. Fusion admission is verified separately." });
}

export async function searchCatalog(source: CatalogSource, query: string, options: SearchOptions): Promise<SearchResult> {
  if (source === "bankr") return ok(await searchBankrAssets(query, options));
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
  return ok({ source, chainId: 8453, assets, nextCursor: page.nextCursor, incomplete: page.incomplete, observedAt: Date.now(),
    coverage: options.feed === "trending" ? "Clanker's Base trending feed. Ranking belongs to Clanker; metadata is not transaction authority."
      : "Clanker's Base launch catalog, newest first. Metadata is not transaction authority." });
}

import type { CatalogHttpResponse, CatalogPage, CatalogRow, CatalogSnapshot, SourceWarning } from "./catalog.js";
import { none, some } from "./result.js";
const fetchedAtMs = 1_800_000_000_000;
const identity = { chainId: 8453, address: "0x1111111111111111111111111111111111111111" };
const context = { source: "clanker", measuredAtMs: some(fetchedAtMs - 1000), fetchedAtMs, block: none() } as const;
export const populatedRow: CatalogRow = {
  identity, execution: { kind: "fork", chainId: 31337, instanceId: "fixture-fork",
    sourceChainId: 8453, forkBlock: { number: "68001930", hash: `0x${"ab".repeat(32)}` } },
  name: "Catalog fixture", symbol: "FIX", logoUrl: none(), provenance: ["clanker"],
  creator: none(), launchedAtMs: none(), reportedChanges: [],
  price: { status: "available", value: { amount: 0, unit: "USD" }, context },
  volume: { status: "stale", value: { amount: 12, unit: "USD", interval: {
    startMs: fetchedAtMs - 86_400_000, endMs: fetchedAtMs, coverage: "partial" } }, context, staleSinceMs: fetchedAtMs },
  change: { status: "unavailable", reason: "not-reported" },
  supplyValueUsd: { status: "unavailable", reason: "not-reported" },
  supply: { status: "available", value: { raw: ((1n << 256n) - 1n).toString(), decimals: 18, currency: identity }, context },
};
const warning = (source: SourceWarning["source"]): SourceWarning => ({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: some(fetchedAtMs + 30_000) });
const page: CatalogPage = {
  query: { search: "", sources: ["clanker", "stocks"], sort: "interleaved-discovery", pageSize: 25, cursor: none() },
  rows: [populatedRow], nextCursor: none(), coverage: "complete", freshness: { status: "fresh" },
  sources: [{ source: "clanker", status: "complete", fetchedAtMs }, { source: "stocks", status: "complete", fetchedAtMs }],
};
const snapshot = (value: CatalogPage): CatalogSnapshot => ({ version: 1, resource: "catalog", streamId: "catalog:fixture-query:first-page", revision: "1", page: value });
const success = (value: CatalogPage): CatalogHttpResponse => ({ status: 200, body: snapshot(value) });
const partial: CatalogPage = { ...page, coverage: "partial", sources: [page.sources[0], { source: "stocks", status: "failed", warning: warning("stocks") }] };
export const catalogFixtures = {
  populated: success(page),
  empty: success({ ...page, rows: [] }),
  partial: success(partial),
  partialEmpty: success({ ...partial, rows: [] }),
  cached: success({ ...page, freshness: { status: "cached", cachedAtMs: fetchedAtMs,
    servedAtMs: fetchedAtMs + 120_000, failures: [warning("clanker"), warning("stocks")] } }),
  failed: { status: 503, body: { code: "CATALOG_UNAVAILABLE", failedSources: [warning("clanker"), warning("stocks")] } },
  singleEmpty: success({ ...page, rows: [], query: { ...page.query, sources: ["clanker"] }, sources: [page.sources[0]] }),
  singleCached: success({ ...page, query: { ...page.query, sources: ["clanker"] }, sources: [page.sources[0]],
    freshness: { status: "cached", cachedAtMs: fetchedAtMs, servedAtMs: fetchedAtMs + 120_000, failures: [warning("clanker")] } }),
  singleFailed: { status: 503, body: { code: "CATALOG_UNAVAILABLE", failedSources: [warning("clanker")] } },
} satisfies Record<string, CatalogHttpResponse>;

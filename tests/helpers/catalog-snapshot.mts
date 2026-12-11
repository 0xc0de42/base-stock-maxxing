import type { Route } from "@playwright/test";
import {
  catalogHttpResponseSchema, catalogQuerySchema, catalogRowSchema, catalogSnapshotSchema, none, some,
  type CatalogRow, type CatalogSource,
} from "@fusion/catalog-contracts";

/** Bind fixture responses to the actual request, exercising the production decoder. */
export function catalogQuery(url: string) {
  const params = new URL(url).searchParams;
  const cursor = params.get("cursor");
  return catalogQuerySchema.parse({
    search: params.get("q") ?? "",
    sources: (params.get("sources") ?? "clanker,bankr,stocks").split(","),
    sort: params.get("sort") ?? "interleaved-discovery",
    pageSize: Number(params.get("limit") ?? 20),
    cursor: cursor ? some(cursor) : none(),
  });
}

export function catalogToken(asset: { token: string; name: string; symbol: string }, source: CatalogSource = "clanker"): CatalogRow {
  return catalogRowSchema.parse({
    identity: { chainId: 8453, address: asset.token },
    execution: { kind: "source-chain" },
    name: asset.name, symbol: asset.symbol, logoUrl: none(), provenance: [source],
    creator: none(), launchedAtMs: none(), reportedChanges: [],
    price: { status: "unavailable", reason: "not-reported" },
    volume: { status: "unavailable", reason: "not-reported" },
    change: { status: "unavailable", reason: "not-reported" },
    supplyValueUsd: { status: "unavailable", reason: "not-reported" },
    supply: { status: "unavailable", reason: "not-reported" },
  });
}

export function fulfillCatalog(route: Route, rows: CatalogRow[], nextCursor: string | null = null) {
  const query = catalogQuery(route.request().url());
  const snapshot = catalogSnapshotSchema.parse({
    version: 1, resource: "catalog", streamId: "browser-fixture", revision: "1",
    page: { query, rows, nextCursor: nextCursor ? some(nextCursor) : none(),
      coverage: "complete", freshness: { status: "fresh" },
      sources: query.sources.map(source => ({ source, status: "complete", fetchedAtMs: Date.now() })),
    },
  });
  return route.fulfill({ status: 200, json: snapshot });
}

export function emptyCatalogSnapshot(route: Route) {
  return fulfillCatalog(route, []);
}

export function unavailableCatalog(route: Route) {
  const query = catalogQuery(route.request().url());
  const response = catalogHttpResponseSchema.parse({ status: 503, body: {
    code: "CATALOG_UNAVAILABLE",
    failedSources: query.sources.map(source => ({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() })),
  } });
  return route.fulfill({ status: response.status, json: response.body });
}

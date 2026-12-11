import { catalogQuerySchema, none, some, type CatalogQuery } from "@fusion/catalog-contracts";

export function parseCatalogQuery(url: URL): CatalogQuery | undefined {
  const allowed = new Set(["q", "sources", "sort", "limit", "cursor"]);
  if ([...url.searchParams.keys()].some(key => !allowed.has(key) || url.searchParams.getAll(key).length !== 1)) return;
  const input = catalogQuerySchema.safeParse({ search: (url.searchParams.get("q") ?? "").trim(),
    sources: (url.searchParams.get("sources") ?? "clanker,bankr,stocks").split(","),
    sort: url.searchParams.get("sort") ?? "interleaved-discovery", pageSize: Number(url.searchParams.get("limit") ?? "20"),
    cursor: url.searchParams.has("cursor") ? some(url.searchParams.get("cursor")) : none() });
  if (!input.success) return;
  // A provider ranking has meaning only within one provider's feed.
  if (input.data.sort === "provider-ranking" && input.data.sources.length !== 1) return;
  return { ...input.data, sources: (["clanker", "bankr", "stocks"] as const).filter(source => input.data.sources.includes(source)) };
}

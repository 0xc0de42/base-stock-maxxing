import {
  catalogQuerySchema,
  decodeCatalogResponse,
  err,
  ok,
  type CatalogClient,
  type CatalogQuery,
  type CatalogReadError,
} from "@fusion/catalog-contracts";

export function catalogQueryKey(query: CatalogQuery): string {
  return JSON.stringify({
    search: query.search.trim(),
    sources: [...query.sources].sort(),
    sort: query.sort,
    pageSize: query.pageSize,
    cursor: query.cursor.kind === "some" ? query.cursor.value : null,
  });
}
const invalidContract = (): CatalogReadError => ({
  code: "INVALID_CONTRACT",
  issues: [{ path: "response", message: "Response does not match catalog request" }],
});

/** Same-origin adapter; injected fetch is useful for handler-level contract tests. */
export function createCatalogClient(fetcher: typeof fetch = fetch): CatalogClient {
  return {
    async read(query, signal) {
      const parsed = catalogQuerySchema.safeParse(query);
      if (!parsed.success || (query.sort === "provider-ranking" && query.sources.length !== 1))
        return err({ code: "INVALID_QUERY" });
      if (signal.aborted) return err({ code: "CANCELLED" });
      const params = new URLSearchParams({
        q: query.search.trim(),
        sources: [...query.sources].sort().join(","),
        sort: query.sort,
        limit: String(query.pageSize),
      });
      if (query.cursor.kind === "some") params.set("cursor", query.cursor.value);
      let response: Response;
      try {
        response = await fetcher(`/api/v1/assets?${params}`, {
          signal,
          headers: { accept: "application/json" },
          cache: "no-store",
        });
      } catch {
        return err({ code: signal.aborted ? "CANCELLED" : "NETWORK_ERROR" });
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return err(signal.aborted ? { code: "CANCELLED" } : invalidContract());
      }
      if (signal.aborted) return err({ code: "CANCELLED" });
      const result = decodeCatalogResponse({ status: response.status, body });
      if (result.kind === "error") return result;
      if (result.value.status !== 200) {
        const failure = result.value.body;
        if (
          failure.code === "CATALOG_UNAVAILABLE" &&
          JSON.stringify(failure.failedSources.map((s) => s.source).sort()) !==
            JSON.stringify([...query.sources].sort())
        )
          return err(invalidContract());
        return err(failure);
      }
      if (catalogQueryKey(result.value.body.page.query) !== catalogQueryKey(query)) return err(invalidContract());
      return ok(result.value.body);
    },
  };
}

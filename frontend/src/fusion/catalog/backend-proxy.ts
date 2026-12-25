import { CATALOG_UPSTREAM_TIMEOUT_MS } from "../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../config/env";
import { serviceFetch } from "./service";
import { parseCatalogQuery } from "../../../../packages/catalog-domain/src/query";
import { decodeCatalogResponse, none } from "@fusion/catalog-contracts";

/** Server-only same-origin bridge. Never forward browser credentials to the backend. */
export function createCatalogProxy(
  path: "/api/v1/assets" | "/api/v1/health",
  fetcher: typeof fetch = fetch,
  settings: FrontendEnvSource = frontendEnv,
) {
  return async (request: Request): Promise<Response> => {
    const query = parseCatalogQuery(new URL(request.url));
    if (path === "/api/v1/assets" && !query)
      return Response.json({ code: "INVALID_QUERY" }, { status: 400, headers: { "cache-control": "no-store" } });
    const unavailable = () =>
      Response.json(
        {
          code: "CATALOG_UNAVAILABLE",
          failedSources: (query?.sources ?? ["clanker", "stocks"]).map((source) => ({
            source,
            code: "SOURCE_UNAVAILABLE",
            retryAtMs: none(),
          })),
        },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    try {
      const options: RequestInit = {
        headers: { accept: "application/json" },
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(CATALOG_UPSTREAM_TIMEOUT_MS)]),
      };
      const upstream = await serviceFetch(fetcher, path + new URL(request.url).search, options, settings);
      const reader = upstream.body?.getReader();
      if (!reader) return unavailable();
      let length = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.length;
          if (length > 2_000_000) return unavailable();
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel();
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (path === "/api/v1/assets" && decodeCatalogResponse({ status: upstream.status, body }).kind === "error")
        return unavailable();
      if (
        path === "/api/v1/health" &&
        (upstream.status !== 200 ||
          typeof body !== "object" ||
          body === null ||
          !("status" in body) ||
          body.status !== "ok" ||
          !("catalogProtocolVersion" in body) ||
          body.catalogProtocolVersion !== 1)
      )
        return unavailable();
      return Response.json(body, { status: upstream.status, headers: { "cache-control": "no-store" } });
    } catch {
      return unavailable();
    }
  };
}

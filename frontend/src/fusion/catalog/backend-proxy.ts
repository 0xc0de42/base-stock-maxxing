import { CATALOG_UPSTREAM_MAX_BYTES, CATALOG_UPSTREAM_TIMEOUT_MS } from "../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../config/env";
import { parseJson } from "../../../../packages/http/src/body";
import { serviceClient } from "./service";
import { parseCatalogQuery } from "../../../../packages/catalog-domain/src/query";
import { decodeCatalogResponse, none } from "@fusion/catalog-contracts";

/** Server-only same-origin bridge. Never forward browser credentials to the backend. */
export function createCatalogProxy(
  path: "/api/v1/assets" | "/api/v1/health",
  fetcher: typeof fetch = fetch,
  settings: FrontendEnvSource = frontendEnv,
) {
  const http = serviceClient(fetcher, settings);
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
    const upstream = await http.send({
      url: path + new URL(request.url).search,
      headers: { accept: "application/json" },
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      timeoutMs: CATALOG_UPSTREAM_TIMEOUT_MS,
      maxBytes: CATALOG_UPSTREAM_MAX_BYTES,
      signal: request.signal,
    });
    if (upstream.kind === "error") return unavailable();
    const { status, bytes } = upstream.value;
    const json = parseJson(bytes);
    if (json.kind === "error") return unavailable();
    const body = json.value;
    if (path === "/api/v1/assets" && decodeCatalogResponse({ status, body }).kind === "error") return unavailable();
    if (
      path === "/api/v1/health" &&
      (status !== 200 ||
        typeof body !== "object" ||
        body === null ||
        !("status" in body) ||
        body.status !== "ok" ||
        !("catalogProtocolVersion" in body) ||
        body.catalogProtocolVersion !== 1)
    )
      return unavailable();
    return Response.json(body, { status, headers: { "cache-control": "no-store" } });
  };
}

import {
  ASSET_UPSTREAM_MAX_BYTES,
  CATALOG_REQUEST_MAX_BYTES,
  CATALOG_UPSTREAM_TIMEOUT_MS,
} from "../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../config/env";
import { readRequestJson } from "../../net/requestBody";
import { parseJson } from "../../../../packages/http/src/body";
import { serviceClient } from "./service";
import {
  decodeAssetLoadRequest,
  decodeAssetLoadHttpResponse,
  decodeAssetLoadRequestV2,
  decodeAssetLoadHttpResponseV2,
  matchesAssetRequest,
  none,
  some,
} from "@fusion/catalog-contracts";

/** Server-only bridge: validates both directions and forwards no browser credentials. */
export function createAssetLoadProxy(
  fetcher: typeof fetch = fetch,
  endpoint: "/api/v1/load" | "/api/v1/assets/trending" = "/api/v1/load",
  settings: FrontendEnvSource = frontendEnv,
) {
  const http = serviceClient(fetcher, settings);
  return async (request: Request): Promise<Response> => {
    const respond = (body: unknown, status: number) =>
      Response.json(body, { status, headers: { "cache-control": "no-store" } });
    const input = await readRequestJson(request, CATALOG_REQUEST_MAX_BYTES);
    if (input.kind === "error") return respond({ code: "INVALID_QUERY" }, 400);
    const decoded =
      input.value && typeof input.value === "object" && "version" in input.value
        ? decodeAssetLoadRequestV2(input.value)
        : decodeAssetLoadRequest(input.value);
    if (decoded.kind === "error") return respond({ code: "INVALID_QUERY" }, 400);
    const accepted = decoded.value;
    const sources = "query" in accepted ? accepted.query.filters.sources : ["fusion", "clanker", "stocks"];
    const unavailable = () =>
      respond(
        {
          code: "ASSETS_UNAVAILABLE",
          sources: sources.map((source) => ({
            source,
            status: "unavailable",
            reason: some("upstream-failure"),
            fetchedAtMs: none(),
            enumeration: "unknown",
            refresh: "idle",
          })),
        },
        503,
      );
    const upstream = await http.send({
      url: endpoint,
      method: "POST",
      body: JSON.stringify(accepted),
      headers: { "content-type": "application/json", accept: "application/json" },
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      timeoutMs: CATALOG_UPSTREAM_TIMEOUT_MS,
      maxBytes: ASSET_UPSTREAM_MAX_BYTES,
      signal: request.signal,
    });
    if (upstream.kind === "error") return unavailable();
    const body = parseJson(upstream.value.bytes);
    if (body.kind === "error") return unavailable();
    const wire = { status: upstream.value.status, body: body.value };
    if ("version" in accepted) {
      const result = decodeAssetLoadHttpResponseV2(wire);
      if (result.kind === "error" || (result.value.status === 200 && !matchesAssetRequest(accepted, result.value.body)))
        return unavailable();
      // The decoder resolves row references for validation. Keep the shared dictionary on the wire.
      return respond(wire.body, wire.status);
    }
    const result = decodeAssetLoadHttpResponse(wire);
    if (result.kind === "error") return unavailable();
    if (result.value.status === 200) {
      const snapshot = result.value.body;
      if (
        accepted.kind === "continue"
          ? snapshot.snapshotId !== accepted.snapshotId ||
            snapshot.pages.length !== 1 ||
            snapshot.pages[0]?.cursor !== accepted.cursor
          : JSON.stringify(snapshot.query) !== JSON.stringify(accepted.query)
      )
        return unavailable();
    }
    return respond(result.value.body, result.value.status);
  };
}

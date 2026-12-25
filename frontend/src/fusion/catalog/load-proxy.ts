import { CATALOG_UPSTREAM_TIMEOUT_MS } from "../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../config/env";
import { serviceFetch } from "./service";
import {
  decodeAssetLoadRequest,
  decodeAssetLoadHttpResponse,
  decodeAssetLoadRequestV2,
  decodeAssetLoadHttpResponseV2,
  matchesAssetRequest,
  none,
  some,
} from "@fusion/catalog-contracts";

export async function readJson(request: Request | Response, limit: number): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > limit) throw new Error("Body limit exceeded");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
/** Server-only bridge: validates both directions and forwards no browser credentials. */
export function createAssetLoadProxy(
  fetcher: typeof fetch = fetch,
  endpoint: "/api/v1/load" | "/api/v1/assets/trending" = "/api/v1/load",
  settings: FrontendEnvSource = frontendEnv,
) {
  return async (request: Request): Promise<Response> => {
    const respond = (body: unknown, status: number) =>
      Response.json(body, { status, headers: { "cache-control": "no-store" } });
    let input: unknown;
    try {
      input = await readJson(request, 16_384);
    } catch {
      return respond({ code: "INVALID_QUERY" }, 400);
    }
    const decoded =
      input && typeof input === "object" && "version" in input
        ? decodeAssetLoadRequestV2(input)
        : decodeAssetLoadRequest(input);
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
    try {
      const options: RequestInit = {
        method: "POST",
        body: JSON.stringify(accepted),
        headers: { "content-type": "application/json", accept: "application/json" },
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(CATALOG_UPSTREAM_TIMEOUT_MS)]),
      };
      const upstream = await serviceFetch(fetcher, endpoint, options, settings);
      const wire = { status: upstream.status, body: await readJson(upstream, 8_000_000) };
      if ("version" in accepted) {
        const result = decodeAssetLoadHttpResponseV2(wire);
        if (
          result.kind === "error" ||
          (result.value.status === 200 && !matchesAssetRequest(accepted, result.value.body))
        )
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
    } catch {
      return unavailable();
    }
  };
}

import { decodeAssetLoadRequest, decodeAssetLoadHttpResponse, none, some } from "@fusion/catalog-contracts";

async function readJson(request: Request | Response, limit: number): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) { const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.length; if (size > limit) throw new Error("Body limit exceeded"); chunks.push(chunk.value); }
  } finally { await reader.cancel(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
/** Server-only bridge: validates both directions and forwards no browser credentials. */
export function createAssetLoadProxy(fetcher: typeof fetch = fetch, endpoint: "/api/v1/load" | "/api/v1/assets/trending" = "/api/v1/load") {
  return async (request: Request): Promise<Response> => {
    const respond = (body: unknown, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
    let input: unknown;
    try { input = await readJson(request, 16_384); } catch { return respond({ code: "INVALID_QUERY" }, 400); }
    const decoded = decodeAssetLoadRequest(input);
    if (decoded.kind === "error") return respond({ code: "INVALID_QUERY" }, 400);
    const sources = decoded.value.kind === "continue" ? ["fusion", "clanker", "bankr", "stocks"] : decoded.value.query.filters.sources;
    const unavailable = () => respond({ code: "ASSETS_UNAVAILABLE", sources: sources.map(source => ({ source, status: "unavailable", reason: some("upstream-failure"), fetchedAtMs: none(), enumeration: "unknown", refresh: "idle" })) }, 503);
    try {
      const target = new URL(endpoint, process.env.CATALOG_BACKEND_URL ?? `http://127.0.0.1:${process.env.CATALOG_PORT ?? "3001"}`);
      const upstream = await fetcher(target, { method: "POST", body: JSON.stringify(decoded.value), headers: { "content-type": "application/json", accept: "application/json" },
        redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]) });
      const result = decodeAssetLoadHttpResponse({ status: upstream.status, body: await readJson(upstream, 8_000_000) });
      if (result.kind === "error") return unavailable();
      if (result.value.status === 200 && (decoded.value.kind === "continue" ? result.value.body.snapshotId !== decoded.value.snapshotId || result.value.body.pages.length !== 1 || result.value.body.pages[0]?.cursor !== decoded.value.cursor : JSON.stringify(result.value.body.query) !== JSON.stringify(decoded.value.query))) return unavailable();
      return respond(result.value.body, result.value.status);
    } catch { return unavailable(); }
  };
}

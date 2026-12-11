import { createAssetLoadServiceV2, type AssetLoadServiceV2 } from "./loadV2";
import { decodeAssetLoadRequest } from "@fusion/catalog-contracts";
import { createAssetLoadService, type AssetLoadService } from "./load";
import { createConfiguredCollection } from "./configured";
export const LOAD_BODY_LIMIT = 16_384;
/** Bound bytes before JSON decoding, including chunked requests without Content-Length. */
export async function readBoundedJson(request: Request): Promise<{ kind: "ok"; value: unknown } | { kind: "error" }> {
  const reader = request.body?.getReader();
  if (!reader) return { kind: "error" };
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      const chunk = await reader.read(); if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > LOAD_BODY_LIMIT) return { kind: "error" };
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return { kind: "ok", value };
  } catch { return { kind: "error" }; }
  finally { await reader.cancel().catch(() => undefined); }
}
export function createAssetLoadHandler(service?: AssetLoadService, mode: "load" | "trending" = "load", v2?: AssetLoadServiceV2) {
  const read = createConfiguredCollection();
  const legacy = service ?? createAssetLoadService(read);
  const current = v2 ?? createAssetLoadServiceV2(read);
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const input = await readBoundedJson(request);
    if (mode === "trending" && input.kind === "ok") {
      const decoded = decodeAssetLoadRequest(input.value);
      if (decoded.kind === "error" || (decoded.value.kind !== "continue" &&
          (decoded.value.query.view !== "picker" || decoded.value.query.sort !== "provider-trending" ||
           decoded.value.query.filters.sources.length !== 1 || decoded.value.query.filters.sources[0] !== "clanker"))) {
        return Response.json({ code: "INVALID_QUERY" }, { status: 400 });
      }
    }
    if (input.kind === "error") return Response.json({ code: "INVALID_QUERY" }, { status: 400 });
    const body = input.value;
    const version2 = mode === "load" && typeof body === "object" && body !== null && "version" in body && body.version === 2;
    const result = await (version2 ? current : legacy)(body);
    return Response.json(result.body, { status: result.status, headers: { "cache-control": "no-store" } });
  };
}

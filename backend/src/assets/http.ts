import { decodeAssetLoadRequest, err, ok, type Result } from "@fusion/catalog-contracts";
import { readBounded } from "../http/body";
import type { CollectionRead } from "./collection";
import { createConfiguredCollection } from "./configured";
import { createAssetLoadService, isTrendingPickerQuery, type AssetLoadService } from "./load";
import { createAssetLoadServiceV2, type AssetLoadServiceV2 } from "./loadV2";

export const LOAD_BODY_LIMIT = 16_384;

const invalidQuery = () => Response.json({ code: "INVALID_QUERY" }, { status: 400 });

/** Read a bounded UTF-8 JSON body. Oversized, undecodable and malformed bodies are all invalid queries. */
async function readJsonBody(request: Request): Promise<Result<unknown, "INVALID_QUERY">> {
  if (!request.body) return err("INVALID_QUERY");
  try {
    const bytes = await readBounded(request.body, LOAD_BODY_LIMIT);
    if (bytes.kind === "error") return err("INVALID_QUERY");
    return ok(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.value)) as unknown);
  } catch {
    // An aborted upload, invalid UTF-8 and invalid JSON are all client input failures.
    return err("INVALID_QUERY");
  }
}

function isVersion2(body: unknown): boolean {
  return typeof body === "object" && body !== null && "version" in body && body.version === 2;
}

/**
 * The asset load contract over a web request. "load" serves both protocol
 * versions; "trending" serves only the original version-1 Trending picker
 * query and its continuations. Services that are not supplied read the
 * configured collection.
 */
export function createAssetLoadHandler(
  service?: AssetLoadService,
  mode: "load" | "trending" = "load",
  v2?: AssetLoadServiceV2,
) {
  let collection: CollectionRead | undefined;
  const configured = () => (collection ??= createConfiguredCollection());
  const legacy = service ?? createAssetLoadService(configured());
  const current = mode === "load" ? (v2 ?? createAssetLoadServiceV2(configured())) : undefined;
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const input = await readJsonBody(request);
    if (input.kind === "error") return invalidQuery();
    if (mode === "trending") {
      const decoded = decodeAssetLoadRequest(input.value);
      if (
        decoded.kind === "error" ||
        (decoded.value.kind !== "continue" && !isTrendingPickerQuery(decoded.value.query))
      )
        return invalidQuery();
    }
    const result = await (current && isVersion2(input.value) ? current : legacy)(input.value);
    return Response.json(result.body, { status: result.status, headers: { "cache-control": "no-store" } });
  };
}

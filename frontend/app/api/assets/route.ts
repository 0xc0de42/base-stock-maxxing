import { searchClankerAssets } from "@/src/fusion/live/venues/clanker-index";
import { searchCatalog } from "@/src/fusion/catalog/server";
import { CATALOG_SOURCES } from "@/src/fusion/catalog/types";
import { jsonResponse } from "@/src/fusion/live/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
let inFlight = 0;

/** A fixed public-index reader. Search results never supply executable routes. */
export async function GET(request: Request) {
  const url = new URL(request.url), query = url.searchParams.get("q") ?? "", cursor = url.searchParams.get("cursor") ?? undefined;
  const limit = Number(url.searchParams.get("limit") ?? 20), requested = url.searchParams.get("source");
  const source = CATALOG_SOURCES.find(value => value === requested);
  if (url.searchParams.has("sources") || url.searchParams.getAll("source").length > 1 || (requested !== null && !source)) return jsonResponse({ error: "Unsupported catalog source." }, 400);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) return jsonResponse({ error: "Page limit must be between 1 and 20." }, 400);
  if (query.length > 64 || (cursor?.length ?? 0) > 4096) return jsonResponse({ error: "Search input is too long." }, 400);
  if (inFlight >= 8) return jsonResponse({ error: "Asset search is busy. Retry shortly." }, 429);
  inFlight++;
  try {
    // Legacy early-Clanker creation receipt lookup retains its original response shape.
    if (!source) return jsonResponse(await searchClankerAssets(query, { cursor, limit, trending: url.searchParams.get("sortBy") === "trending", recent: url.searchParams.get("sortBy") === "deployed-at" }));
    const result = await searchCatalog(source, query, { request, cursor, limit, feed: url.searchParams.get("sortBy") === "trending" ? "trending" : "recent" });
    if (result.kind === "ok") return jsonResponse(result.value);
    const { code } = result.error;
    if (code === "STALE_CURSOR") return jsonResponse({ error: "Refresh this catalog source." }, 409);
    if (code === "INVALID_QUERY") return jsonResponse({ error: "Invalid catalog request." }, 400);
    if (code === "RATE_LIMITED") return jsonResponse({ error: "Asset search is busy. Retry shortly." }, 429);
    return jsonResponse({ error: "This catalog source is unavailable. Other sources remain available." }, 502);
  } catch {
    return jsonResponse({ error: "This catalog source is unavailable. Other sources remain available." }, 502);
  } finally { inFlight--; }
}

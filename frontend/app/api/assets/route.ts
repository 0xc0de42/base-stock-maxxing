import { searchClankerAssets } from "@/src/fusion/live/venues/clanker-index";
import { searchCatalog } from "@/src/fusion/catalog/server";
import { CATALOG_SOURCES, type CatalogSource } from "@/src/fusion/catalog/types";
import { jsonResponse } from "@/src/fusion/live/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
let inFlight = 0;

/** A fixed public-index reader. Search results never supply executable routes. */
export async function GET(request: Request) {
  const url = new URL(request.url), query = url.searchParams.get("q") ?? "", cursor = url.searchParams.get("cursor") ?? undefined;
  const limit = Number(url.searchParams.get("limit") ?? 20), source = url.searchParams.get("source");
  if (source !== null && !CATALOG_SOURCES.includes(source as CatalogSource)) return jsonResponse({ error: "Unsupported catalog source." }, 400);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) return jsonResponse({ error: "Page limit must be between 1 and 20." }, 400);
  if (query.length > 64 || (cursor?.length ?? 0) > 4096) return jsonResponse({ error: "Search input is too long." }, 400);
  if (inFlight >= 8) return jsonResponse({ error: "Asset search is busy. Retry shortly." }, 429);
  inFlight++;
  try {
    // Legacy early-Clanker creation receipt lookup retains its original response shape.
    if (source === null) return jsonResponse(await searchClankerAssets(query, { cursor, limit, trending: url.searchParams.get("sortBy") === "trending", recent: url.searchParams.get("sortBy") === "deployed-at" }));
    return jsonResponse(await searchCatalog(source as CatalogSource, query, { cursor, limit, feed: url.searchParams.get("sortBy") === "trending" ? "trending" : "recent" }));
  } catch {
    return jsonResponse({ error: "This catalog source is unavailable. Other sources remain available." }, 502);
  } finally { inFlight--; }
}

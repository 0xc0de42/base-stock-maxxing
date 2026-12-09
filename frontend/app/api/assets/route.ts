import { searchVenueAssets } from "@/src/fusion/live/selectedVenue";
import { jsonResponse } from "@/src/fusion/live/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
let inFlight = 0;

/** A fixed public-index reader. Search results never supply executable routes. */
export async function GET(request: Request) {
  const url = new URL(request.url), query = url.searchParams.get("q") ?? "", cursor = url.searchParams.get("cursor") ?? undefined;
  const limit = Number(url.searchParams.get("limit") ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) return jsonResponse({ error: "Page limit must be between 1 and 20." }, 400);
  if (query.length > 64 || (cursor?.length ?? 0) > 4096) return jsonResponse({ error: "Search input is too long." }, 400);
  if (inFlight >= 4) return jsonResponse({ error: "Asset search is busy. Retry shortly." }, 429);
  inFlight++;
  try {
    return jsonResponse(await searchVenueAssets(query, { cursor, limit, trending: url.searchParams.get("sortBy") === "trending", recent: url.searchParams.get("sortBy") === "deployed-at" }));
  } catch {
    return jsonResponse({ error: "The native asset index is unavailable. You can still add an asset by its Base address." }, 502);
  } finally { inFlight--; }
}

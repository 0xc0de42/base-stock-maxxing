import { jsonResponse } from "../../../../src/fusion/live/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Retired endpoint: reject before reading configuration, request bodies or RPC. */
export async function POST(_request: Request): Promise<Response> {
  return jsonResponse({ error: {
    code: "UNSUPPORTED_LAUNCH_VENUE",
    message: "Native Fusion launches support Clanker only. Existing Bankr positions remain accessible.",
  } }, 410);
}

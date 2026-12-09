import { loadDeployment, configuredRpc, selectedVenue } from "@/src/fusion/live/server/config";
import { jsonResponse } from "@/src/fusion/live/server/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET() {
  try {
    const manifest = await loadDeployment();
    configuredRpc();
    return jsonResponse({ configured: true, venue: selectedVenue, manifest, metadataUpload: !!process.env.PINATA_JWT });
  } catch (error) {
    return jsonResponse({ configured: false, venue: selectedVenue, message: error instanceof Error ? error.message : "Configuration unavailable." });
  }
}

import { loadApplicationConfiguration, configuredRpc, selectedVenue } from "@/src/fusion/live/server/config";
import { jsonResponse } from "@/src/fusion/live/server/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET() {
  try {
    const configuration = await loadApplicationConfiguration();
    const manifest =
      "issuanceModel" in configuration ? configuration : configuration.deployments[configuration.defaultVenue]!;
    if (process.env.APP_ENV !== undefined) {
      return jsonResponse({
        configured: true,
        venue: "index",
        manifest,
        localWalletRpc: process.env.WALLET_RPC_URL,
        metadataUpload: false,
      });
    }
    const rpc = new URL(configuredRpc());
    // Only a bare loopback origin is suitable for adding a local wallet network.
    const localWalletRpc =
      manifest.chainId === 31337 &&
      ["localhost", "127.0.0.1", "[::1]"].includes(rpc.hostname) &&
      !rpc.username &&
      !rpc.password &&
      !rpc.search &&
      !rpc.hash &&
      rpc.pathname === "/"
        ? rpc.origin
        : undefined;
    return jsonResponse({
      configured: true,
      ...("deployments" in configuration ? configuration : {}),
      venue: "issuanceModel" in manifest ? "index" : manifest.venue,
      manifest,
      localWalletRpc,
      metadataUpload: !("issuanceModel" in manifest) && !!process.env.PINATA_JWT,
    });
  } catch (error) {
    return jsonResponse({
      configured: false,
      venue: selectedVenue,
      message: error instanceof Error ? error.message : "Configuration unavailable.",
    });
  }
}

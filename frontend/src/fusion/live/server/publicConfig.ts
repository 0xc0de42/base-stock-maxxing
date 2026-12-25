import { ANVIL_CHAIN_ID } from "../../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../../config/env";
import { loadApplicationConfiguration, selectedVenue, serverSettings } from "./config";
import { jsonResponse } from "./http";

/** Answers the page's request for the deployment it shows and for what this server supports. */
export function createPublicConfig(settings: FrontendEnvSource = frontendEnv): () => Promise<Response> {
  return async () => {
    try {
      const config = serverSettings(settings);
      const configuration = await loadApplicationConfiguration(config);
      const manifest =
        "issuanceModel" in configuration ? configuration : configuration.deployments[configuration.defaultVenue]!;
      if (config.APP_ENV !== undefined) {
        return jsonResponse({
          configured: true,
          venue: "index",
          manifest,
          localWalletRpc: config.WALLET_RPC_URL,
          metadataUpload: false,
        });
      }
      const rpc = new URL(config.RPC_URL);
      // Only a bare loopback origin is suitable for adding a local wallet network.
      const localWalletRpc =
        manifest.chainId === ANVIL_CHAIN_ID &&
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
        // The settings are refused unless publishing and its secret are set together.
        metadataUpload: !("issuanceModel" in manifest) && config.METADATA_PUBLISHING === "1",
      });
    } catch (error) {
      return jsonResponse({
        configured: false,
        venue: selectedVenue,
        message: error instanceof Error ? error.message : "Configuration unavailable.",
      });
    }
  };
}

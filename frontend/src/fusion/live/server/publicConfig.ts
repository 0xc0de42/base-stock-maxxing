import { ANVIL_CHAIN_ID } from "../../../config/constants";
import { LIVE_CHAIN_ONLY, servesChain } from "../../../config/liveChain";
import { frontendEnv, type FrontendEnvSource } from "../../../config/env";
import { loadApplicationConfiguration, serverSettings, type ConfigurationFailure } from "./config";
import { failureText } from "./failure";
import { jsonResponse } from "./http";

const notConfigured = (failure: ConfigurationFailure) =>
  jsonResponse({ configured: false, message: failureText(failure, "Configuration unavailable.") });

/** Answers the page's request for the deployment it shows and for what this server supports. */
export function createPublicConfig(settings: FrontendEnvSource = frontendEnv): () => Promise<Response> {
  return async () => {
    const loaded = serverSettings(settings);
    if (loaded.kind === "error") return notConfigured(loaded.error);
    const config = loaded.value;
    const deployment = await loadApplicationConfiguration(config);
    if (deployment.kind === "error") return notConfigured(deployment.error);
    const manifest = deployment.value;
    if (!servesChain(manifest.chainId)) return jsonResponse({ configured: false, message: LIVE_CHAIN_ONLY });
    if (config.APP_ENV !== undefined) {
      return jsonResponse({
        configured: true,
        venue: "index",
        manifest,
        localWalletRpc: config.WALLET_RPC_URL,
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
      venue: "index",
      manifest,
      localWalletRpc,
    });
  };
}

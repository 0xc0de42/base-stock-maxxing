import { logger } from "../../config/logger";
import type { LaunchEvidence } from "../live/launchReceipt";
import type { Ctx } from "../shell/context";

/** Only the active review or an explicit status check may navigate. */
export function openVerifiedLaunch(
  host: Pick<Ctx, "wallet" | "liveBackend" | "indexClient" | "open" | "refresh">,
  evidence: LaunchEvidence,
): boolean {
  const { wallet } = host;
  const manifest = host.indexClient?.manifest ?? host.liveBackend?.manifest;
  if (
    !wallet.isConnected ||
    wallet.isWrongNetwork ||
    wallet.address?.toLowerCase() !== evidence.account.toLowerCase() ||
    !manifest ||
    manifest.chainId !== evidence.chainId ||
    manifest.contracts.factory.toLowerCase() !== evidence.factory.toLowerCase() ||
    (host.indexClient ? "deposit" : "inventory") !== evidence.issuanceModel
  )
    return false;
  host.open(evidence.share, { chainId: evidence.chainId, address: evidence.share });
  void host.refresh().catch((error) => logger.warn("launch.refresh.deferred", { error }));
  return true;
}

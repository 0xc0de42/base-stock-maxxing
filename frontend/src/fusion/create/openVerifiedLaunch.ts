import { logger } from "../../config/logger";
import type { LaunchEvidence } from "../live/launchReceipt";
import type { Ctx } from "../shell/context";

/** Only the active review or an explicit status check may navigate. */
export function openVerifiedLaunch(
  host: Pick<Ctx, "wallet" | "indexClient" | "open" | "refresh">,
  evidence: LaunchEvidence,
): boolean {
  const { wallet } = host;
  const manifest = host.indexClient.manifest;
  if (
    !wallet.isConnected ||
    wallet.isWrongNetwork ||
    wallet.address?.toLowerCase() !== evidence.account.toLowerCase() ||
    manifest.chainId !== evidence.chainId ||
    manifest.contracts.factory.toLowerCase() !== evidence.factory.toLowerCase() ||
    evidence.issuanceModel !== "deposit"
  )
    return false;
  host.open(evidence.share, { chainId: evidence.chainId, address: evidence.share });
  void host.refresh().catch((error) => logger.warn("launch.refresh.deferred", { error }));
  return true;
}

import { ANVIL_CHAIN_ID, SUPPORTED_CHAIN_IDS } from "../../config/constants";
import type { DeploymentManifest } from "./types";
export function executionEnabled(manifest: DeploymentManifest): boolean {
  return (
    SUPPORTED_CHAIN_IDS.includes(manifest.chainId) &&
    (manifest.executionEnabled === true || (manifest.chainId === ANVIL_CHAIN_ID && manifest.executionEnabled !== false))
  );
}
export function requireExecution(manifest: DeploymentManifest): void {
  if (!executionEnabled(manifest))
    throw new Error(
      "Transactions are disabled for this deployment. Enable execution only after its contracts and native policy are validated.",
    );
}

import type { DeploymentManifest } from "./types";
export function executionEnabled(manifest: DeploymentManifest): boolean {
  return (
    [31337, 8453].includes(manifest.chainId) &&
    (manifest.executionEnabled === true || (manifest.chainId === 31337 && manifest.executionEnabled !== false))
  );
}
export function requireExecution(manifest: DeploymentManifest): void {
  if (!executionEnabled(manifest))
    throw new Error(
      "Transactions are disabled for this deployment. Enable execution only after its contracts and native policy are validated.",
    );
}

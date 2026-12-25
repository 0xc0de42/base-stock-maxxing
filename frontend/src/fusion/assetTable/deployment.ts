import type { AssetDeploymentScope } from "../assets/views";
import type { FusionRuntime } from "../ports";

/** The index deployment whose asset tables this runtime shows. Wallet connection never changes it. */
export function assetDeployment({ indexClient }: Pick<FusionRuntime, "indexClient">): AssetDeploymentScope {
  const { chainId, contracts } = indexClient.manifest;
  return { chainId, contracts: { factory: contracts.factory } };
}

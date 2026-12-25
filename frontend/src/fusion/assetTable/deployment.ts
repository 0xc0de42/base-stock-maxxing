import { none, some, type Option } from "@fusion/catalog-contracts";
import { unifiedAssetDataEnabled } from "../../config/publicEnv";
import type { AssetDeploymentScope } from "../assets/views";
import type { FusionRuntime } from "../ports";

/** The deployment whose unified asset tables this runtime shows: the configured deposit index when present,
 * otherwise the configured native deployment. Wallet connection never changes it. None keeps the legacy path
 * (rollout switch off or no configured deployment, e.g. the design demo). */
export function assetDeployment(
  runtime: Pick<FusionRuntime, "indexClient" | "liveBackend">,
): Option<AssetDeploymentScope> {
  if (!unifiedAssetDataEnabled()) return none();
  const manifest = runtime.indexClient?.manifest ?? runtime.liveBackend?.manifest;
  return manifest ? some({ chainId: manifest.chainId, contracts: { factory: manifest.contracts.factory } }) : none();
}

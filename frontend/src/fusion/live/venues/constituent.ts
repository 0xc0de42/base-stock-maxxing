import type { AbstractProvider } from "ethers";
import type { Address, DeploymentManifest, PoolKey } from "../types";
import { assessConstituent as assess } from "../../../../../packages/fusion-read/src/constituent";
import { launchHints } from "./clanker-launch-hints";
export type { ConstituentEligibility } from "../../../../../packages/fusion-read/src/constituent";
export function assessConstituent(
  provider: Parameters<typeof assess>[0],
  manifest: Parameters<typeof assess>[1],
  token: Parameters<typeof assess>[2],
  block: Parameters<typeof assess>[3],
  route?: PoolKey[],
  approved: DeploymentManifest[] = [],
) {
  return assess(provider, manifest, token, block, route, approved, launchHints(manifest));
}

export async function resolveConstituentRoute(
  provider: AbstractProvider,
  manifest: DeploymentManifest,
  token: Address,
  approvedDeployments: DeploymentManifest[] = [],
): Promise<PoolKey[] | null> {
  try {
    const block = await provider.getBlock("latest");
    if (!block?.hash) return null;
    return (
      await assessConstituent(
        provider,
        manifest,
        token,
        { number: block.number, hash: block.hash, timestamp: block.timestamp },
        undefined,
        approvedDeployments,
      )
    ).route;
  } catch {
    return null;
  }
}

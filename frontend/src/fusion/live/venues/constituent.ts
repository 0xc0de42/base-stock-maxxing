import type { AbstractProvider } from "ethers";
import type { Address, DeploymentManifest, PoolKey } from "../types";
import { assessConstituent as assess } from "../../../../../packages/fusion-read/src/constituent";
import { bankrRequire } from "./bankr-routes";
import { legacyLaunchHint, forgetClankerLaunchHint } from "./clanker-launch-hints";
export type { ConstituentEligibility } from "../../../../../packages/fusion-read/src/constituent";
export function assessConstituent(provider: Parameters<typeof assess>[0], manifest: Parameters<typeof assess>[1], token: Parameters<typeof assess>[2], block: Parameters<typeof assess>[3], route?: PoolKey[], approved: DeploymentManifest[] = []) {
  return assess(provider, manifest, token, block, route, approved, { lookup: legacyLaunchHint, forget: forgetClankerLaunchHint });
}

export async function resolveConstituentRoute(provider: AbstractProvider, manifest: DeploymentManifest, token: Address,
  approvedDeployments: DeploymentManifest[] = []): Promise<PoolKey[] | null> {
  try {
    const block = await provider.getBlock("latest");
    bankrRequire(block?.hash, "No confirmed constituent snapshot");
    return (await assessConstituent(provider, manifest, token,
      { number: block.number, hash: block.hash, timestamp: block.timestamp }, undefined, approvedDeployments)).route;
  } catch { return null; }
}

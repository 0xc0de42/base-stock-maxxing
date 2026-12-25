import { ZeroAddress, getAddress, type AbstractProvider } from "ethers";
import type { Address, DeploymentManifest, PoolKey } from "../types";
import { assessClankerConstituent } from "./clanker-eligibility";
import { sameAddress } from "../units";

export async function resolveClankerAssetRoute(
  provider: AbstractProvider,
  manifest: DeploymentManifest,
  token: Address,
): Promise<PoolKey[] | null> {
  try {
    if (
      manifest.venue !== "clanker" ||
      ![8453, 31337].includes(manifest.chainId) ||
      (await provider.getNetwork()).chainId !== BigInt(manifest.chainId)
    )
      return null;
    if (getAddress(token) === ZeroAddress) return null;
    if (sameAddress(token, getAddress(manifest.settlementToken))) return [];
    const block = await provider.getBlock("latest");
    if (!block?.hash) return null;
    return (
      await assessClankerConstituent(provider, manifest, token, {
        number: block.number,
        hash: block.hash,
        timestamp: block.timestamp,
      })
    ).route;
  } catch {
    return null;
  }
}

import type { AssetInfo } from "./core";
import type { LiveSnapshot } from "./live/types";

/** LiveBackend.load verifies factory wiring, event identity, isVault, vaultOf and vault.token
 * at the snapshot block. Only its successful market reads enter the picker. */
export function registryAssets(snapshot?: LiveSnapshot): Record<string, AssetInfo> {
  const assets: Record<string, AssetInfo> = {};
  for (const market of [...(snapshot?.markets ?? [])].sort((a, b) => b.launchBlock - a.launchBlock)) {
    const { address, symbol, name } = market.token;
    assets[address.toLowerCase()] = {
      address, symbol, name, source: "fusion-registry", nameKey: "", group: "graduate",
      pool: null, change: 0, trending: { creator: market.creator },
    };
  }
  return assets;
}

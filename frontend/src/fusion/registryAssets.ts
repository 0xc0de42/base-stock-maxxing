import type { AssetInfo } from "./core";
import type { DeploymentManifest, LiveSnapshot } from "./live/types";

/** LiveBackend.load verifies factory wiring, event identity, isVault, vaultOf and vault.token
 * at the snapshot block. Only its successful market reads enter the picker. */
export function registryAssets(snapshot?: LiveSnapshot): Record<string, AssetInfo> {
  const assets: Record<string, AssetInfo> = {};
  for (const market of [...(snapshot?.markets ?? [])].sort((a, b) => b.launchBlock - a.launchBlock)) {
    const { address, symbol, name } = market.token;
    const nativeVenue = market.issuanceModel === "deposit" ? undefined : market.venue;
    const launchTime = market.launchedAt ?? market.launchTimestamp;
    assets[address.toLowerCase()] = {
      address,
      symbol,
      name,
      chainId: snapshot!.chainId,
      source: "fusion-registry",
      sources: ["fusion"],
      launchVenue: nativeVenue,
      category: "crypto",
      nameKey: "",
      group: "graduate",
      fusionRegistration: {
        factory: market.factory ?? snapshot!.deployments?.[market.venue]?.factory ?? snapshot!.factory,
        vault: market.vault,
        venue: nativeVenue,
      },
      capability: {
        inKind: "unknown",
        quote: "unknown",
        reason: "Verified Fusion portfolio. Constituent use and routes require launch review.",
      },
      pool: null,
      change: 0,
      trending: {
        creator: market.creator,
        createdAt: launchTime ? new Date(launchTime * 1000).toISOString() : undefined,
      },
    };
  }
  return assets;
}

/** Operator candidates supplement, but do not depend on, the public catalogs.
 * An operator declaration does not replace current ERC20/route/funded checks. */
export function configuredAssets(manifest?: DeploymentManifest, snapshot?: LiveSnapshot): Record<string, AssetInfo> {
  const assets: Record<string, AssetInfo> = {};
  for (const entry of manifest?.assets ?? []) {
    if (!/^0x[\da-f]{40}$/i.test(entry.address) || /^0x0{40}$/i.test(entry.address)) continue;
    const key = entry.address.toLowerCase();
    const meta = snapshot?.markets
      .flatMap((market) => [market.token, ...market.assets])
      .find((token) => token.address.toLowerCase() === key);
    assets[key] = {
      address: entry.address,
      chainId: manifest!.chainId,
      symbol: meta?.symbol ?? entry.address.slice(0, 10),
      name:
        meta?.name ?? (typeof entry.label === "string" ? entry.label.slice(0, 200) : "Operator-configured candidate"),
      nameKey: "",
      sources: ["operator"],
      source: "operator-manifest",
      category: entry.assetClass ?? "unknown",
      group: entry.assetClass === "stock" ? "stock" : "graduate",
      pool: null,
      change: 0,
      capability: {
        inKind: "unknown",
        quote: "unknown",
        reason:
          "Configured candidate. Current admission, exact transfers and settlement routes are checked during launch review.",
      },
      catalogNote:
        entry.assetClass === "stock"
          ? `Operator-classified stock${entry.issuer ? ` · issuer declaration: ${entry.issuer}` : ""}. This metadata is not a transaction approval.`
          : "Operator-configured candidate. Token metadata and transaction capability are verified before launch.",
    };
  }
  return assets;
}

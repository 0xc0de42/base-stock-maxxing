import { Contract, type AbstractProvider } from "ethers";
import { assetRowSchema, none, type AssetRow, type ExecutionContext } from "@fusion/catalog-contracts";
import { localV3Markets, localV4Markets } from "../../../packages/catalog-domain/src/local-clanker-markets";
import { BASE_CLANKER_DEPLOYMENTS } from "../../../packages/catalog-domain/src/clanker-deployments";
import { INDEX_ERC20_ABI, INDEX_FACTORY_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { verifyStrategyWiring } from "../../../packages/fusion-read/src/strategyWiring";
import type { DepositDeployment } from "./deployment";
import { missing } from "./normalize";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID } from "../config/constants";

const reviewed = new Set([...localV3Markets, ...localV4Markets].map(([, address]) => address.toLowerCase()));
const v5Factory = BASE_CLANKER_DEPLOYMENTS.find((entry) => entry.version === "v5")?.factory;
const routerAbi = [
  "function settlementToken() view returns(address)",
  "function nativeFactory() view returns(address)",
  "function assetKind(address) view returns(uint8)",
];

/** Identity-only discovery for configured Clanker routes beyond the provider's ranked window. */
export function approvedVaultClankerAssets(
  manifest: Extract<DepositDeployment, { issuanceModel: "clanker-vault" }>,
  execution: ExecutionContext,
  provider: AbstractProvider,
) {
  const { settlementToken, contracts } = manifest;
  const deploymentId = contracts.factory.toLowerCase();
  const candidates = [...new Set(manifest.assets?.map((asset) => asset.address.toLowerCase()) ?? [])].filter(
    (address) => address !== settlementToken.toLowerCase(),
  );
  return async (address?: string): Promise<AssetRow[]> => {
    const selected = address ? candidates.filter((candidate) => candidate === address) : candidates;
    if (!v5Factory || !selected.length) return [];
    const head = await provider.getBlock("latest");
    if (!head?.hash || head.number < manifest.deploymentBlock) return [];
    const at = { blockTag: head.number };
    const factory = new Contract(contracts.factory, INDEX_FACTORY_ABI, provider);
    const router = new Contract(contracts.executor, routerAbi, provider);
    if (manifest.executionVersion === 6) {
      if (execution.kind !== "fork" || execution.chainId !== manifest.chainId) return [];
      await verifyStrategyWiring(provider, manifest, head.number);
    } else {
      const [model, version, executor, settlement] = await Promise.all([
        factory.issuanceModel(at),
        factory.executionVersion(at),
        factory.executor(at),
        router.settlementToken(at),
      ]);
      if (
        model !== manifest.issuanceModel ||
        version !== BigInt(manifest.executionVersion) ||
        executor.toLowerCase() !== contracts.executor.toLowerCase() ||
        settlement.toLowerCase() !== settlementToken.toLowerCase()
      )
        return [];
    }
    if ((await router.nativeFactory(at)).toLowerCase() !== v5Factory.toLowerCase()) return [];
    const native = new Contract(v5Factory, ["function isLaunchToken(address) view returns(bool)"], provider);
    const rows = await Promise.allSettled(
      selected.map(async (asset) => {
        const kind: unknown = await router.assetKind(asset, at);
        if (kind === 3n) {
          if (execution.kind !== "fork" || execution.chainId !== ANVIL_CHAIN_ID || !reviewed.has(asset))
            return undefined;
        } else if (kind !== 2n || (await native.isLaunchToken(asset, at)) !== true) return undefined;
        const token = new Contract(asset, INDEX_ERC20_ABI, provider);
        const [name, symbol] = await Promise.all([token.name(at), token.symbol(at)]);
        return assetRowSchema.parse({
          identity: { chainId: BASE_CHAIN_ID, address: asset },
          execution,
          classification: "token",
          provenance: ["clanker"],
          metadata: { name, symbol, image: none(), creator: none(), createdAtMs: none() },
          valuation: { primary: missing("not-reported"), alternatives: [] },
          returns: {
            "1h": missing("not-reported"),
            "4h": missing("not-reported"),
            "12h": missing("not-reported"),
            "24h": missing("not-reported"),
          },
          supplyValue: missing("not-reported"),
          volume24h: missing("not-reported"),
          holders: missing("not-reported"),
          capabilities: { status: "unverified", deploymentId },
          extension: { kind: "none" },
        });
      }),
    );
    if ((await provider.getBlock(head.number))?.hash !== head.hash) return [];
    return rows.flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : []));
  };
}

import { err, none, some, type ExecutionContext, type Result, type AssetLoadError } from "@fusion/catalog-contracts";
import { createAssetCollection, type CollectionRead } from "./collection";
import { loadReadDeployment } from "./deployment";
import { createNativeFusionReader } from "./native";
import { createFusionReader, rpcProvider, type FusionCollection } from "./fusion";
import { createImageReader } from "./images";
/** Lazy startup keeps /health and the legacy catalog available without a deployment. */
export function createConfiguredCollection(env: NodeJS.ProcessEnv = process.env): CollectionRead {
  let initialize: Promise<Result<CollectionRead, AssetLoadError>> | undefined;
  return async scope => {
    initialize ??= (async (): Promise<Result<CollectionRead, AssetLoadError>> => {
      const deployment = await loadReadDeployment(env);
      if (deployment.kind === "error") return err({ code: "UNSUPPORTED_DEPLOYMENT" });
      const manifest = deployment.value.manifest, deploymentId = manifest.contracts.factory.toLowerCase();
      const images = createImageReader({ chainId: manifest.chainId, identityOrigin: env.FUSION_IDENTITY_ORIGIN, identityDirectory: env.FUSION_IDENTITY_DIRECTORY });
      const provider = rpcProvider(env.LOCAL_BASE_RPC_URL ?? env.BASE_RPC_URL ?? "https://mainnet.base.org");
      let execution: ExecutionContext = { kind: "source-chain" };
      if (manifest.chainId !== 8453) {
        try {
          const origin = await provider.getBlock(manifest.deploymentBlock);
          if (!origin?.hash) throw new Error("Fork origin unavailable");
          execution = { kind: "fork", chainId: manifest.chainId, sourceChainId: 8453, instanceId: `${deploymentId}:${origin.hash}`.slice(0, 128), forkBlock: { number: String(origin.number), hash: origin.hash } };
        } catch {
          provider.destroy();
          return err({ code: "ASSETS_UNAVAILABLE", sources: [{ source: "fusion", status: "unavailable", reason: some("upstream-failure"), fetchedAtMs: none(), enumeration: "unknown", refresh: "idle" }] });
        }
      }
      const validateFusion = async (collection: FusionCollection): Promise<boolean> => {
        try {
          if ((await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) return false;
          const blocks = new Map<string, string>();
          if (collection.execution.kind === "fork") blocks.set(collection.execution.forkBlock.number, collection.execution.forkBlock.hash);
          for (const row of collection.rows) {
            const metrics = [row.valuation.primary, ...row.valuation.alternatives, row.supplyValue,
              ...(row.extension.kind === "fusion" ? [row.extension.backing] : [])];
            for (const metric of metrics) if ((metric.status === "available" || metric.status === "stale") && metric.context.block.kind === "some") {
              const block = metric.context.block.value;
              if (blocks.has(block.number) && blocks.get(block.number) !== block.hash) return false;
              blocks.set(block.number, block.hash);
            }
          }
          for (const [number, hash] of blocks) if ((await provider.getBlock(Number(number)))?.hash !== hash) return false;
          return true;
        } catch { return false; }
      };
      return { kind: "ok", value: createAssetCollection([{ deploymentId, chainId: 8453, execution, validateFusion, fusion: deployment.value.kind === "deposit" ? createFusionReader(deployment.value.manifest, provider, Date.now, images) : createNativeFusionReader(deployment.value.manifest, provider, Date.now, deployment.value.approved, images) }]) };
    })();
    const configured = await initialize;
    if (configured.kind === "error") { initialize = undefined; return configured; }
    return configured.value(scope);
  };
}

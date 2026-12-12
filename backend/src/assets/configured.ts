import { indexedFork, indexedForkBlock } from "./indexedFork";
import { err, hashSchema, none, ok, some, type ExecutionContext, type Result } from "@fusion/catalog-contracts";
import { createAssetCollection, REGISTRY_TTL_MS, withinDeadline, type CollectionRead } from "./collection";
import { loadReadDeployments, type ReadDeployment } from "./deployment";
import { createNativeFusionReader } from "./native";
import { createFusionReader, rpcProvider, type FusionCollection } from "./fusion";
import { createImageReader } from "./images";
import { publicRegistry, VALUATION_INTERVAL_MS } from "./registration";
import { approvedVaultClankerAssets } from "./approvedVaultAssets";

type Origin = { chainId: bigint; number: number; hash: string | null; sourceBlock?: typeof indexedForkBlock };
type ConfiguredFork = { hash: string; read: CollectionRead };

/** Resolve the fork before publishing even provider-only rows. A replacement origin
 * gets a fresh scanner, source cache and valuation cache. In-flight old reads cannot escape. */
export function forkScopedCollection(deployment: { chainId: number; deploymentBlock: number; deploymentId: string },
  readOrigin: () => Promise<Origin | undefined>, create: (execution: ExecutionContext) => CollectionRead,
  now = Date.now, timeoutMs = 1_000): CollectionRead {
  let current: ConfiguredFork | undefined;
  let probe: Promise<void> | undefined;
  let nextProbe = -Infinity;
  async function update() {
    const origin = await withinDeadline(readOrigin().catch(() => undefined), AbortSignal.timeout(timeoutMs), undefined);
    if (!origin || origin.chainId !== BigInt(deployment.chainId) || origin.number !== deployment.deploymentBlock ||
        !origin.hash || !hashSchema.safeParse(origin.hash).success) {
      current = undefined;
      return;
    }
    if (current?.hash === origin.hash) return;
    const execution: ExecutionContext = { kind: "fork", chainId: deployment.chainId, sourceChainId: 8453,
      instanceId: deployment.deploymentId + ":" + origin.hash, forkBlock: origin.sourceBlock ?? { number: String(origin.number), hash: origin.hash } };
    current = { hash: origin.hash, read: create(execution) };
  }
  async function ensureCurrent() {
    if (!probe && now() >= nextProbe) {
      nextProbe = now() + REGISTRY_TTL_MS;
      probe = update().finally(() => { probe = undefined; });
    }
    if (probe) await probe;
  }
  return async (scope, sources, addresses, allowMissingClanker) => {
    if (scope.chainId !== 8453 || scope.deploymentId !== deployment.deploymentId) return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    await ensureCurrent();
    const instance = current;
    if (!instance) return err({ code: "ASSETS_UNAVAILABLE", sources: (sources ?? ["fusion", "clanker", "stocks"]).map(source => ({
      source, status: "unavailable", reason: some("upstream-failure"), fetchedAtMs: none(), enumeration: "unknown", refresh: "idle" })) });
    const result = await instance.read(scope, sources, addresses, allowMissingClanker);
    await ensureCurrent();
    return instance === current ? result : err({ code: "STALE_CURSOR" });
  };
}

/** One non-overlapping warm read per active deployment. User reads share the
 * underlying collection's in-flight source promise. Timer reads never renew the lease. */
export function activeRegistry(read: CollectionRead, deploymentId: string, now = Date.now): CollectionRead {
  const scope = { chainId: 8453, deploymentId };
  let activeUntil = 0;
  let scheduled = false;
  function schedule() {
    if (scheduled || now() + REGISTRY_TTL_MS >= activeUntil) return;
    scheduled = true;
    const timer = setTimeout(() => {
      if (now() >= activeUntil) { scheduled = false; return; }
      void read(scope, ["fusion"]).catch(() => {
        // A rejected adapter (as opposed to a typed read failure) stops the background job.
        activeUntil = 0;
      }).finally(() => { scheduled = false; schedule(); });
    }, REGISTRY_TTL_MS);
    timer.unref();
  }
  return (requested, sources, addresses, allowMissingClanker) => {
    if (requested.chainId === scope.chainId && requested.deploymentId === deploymentId && (!sources || sources.includes("fusion"))) {
      activeUntil = now() + 30_000;
      schedule();
    }
    return read(requested, sources, addresses, allowMissingClanker);
  };
}

/** Explicit operator override; aggressive intervals require a deliberate configuration. */
export function valuationInterval(value: unknown): Result<number, { code: "INVALID_VALUATION_INTERVAL" }> {
  if (value === undefined) return ok(VALUATION_INTERVAL_MS);
  if (typeof value !== "string" || !/^\d+$/.test(value)) return err({ code: "INVALID_VALUATION_INTERVAL" });
  const interval = Number(value);
  return Number.isSafeInteger(interval) && interval >= 15_000 && interval <= 120_000
    ? ok(interval) : err({ code: "INVALID_VALUATION_INTERVAL" });
}

function configuredReader(deployment: ReadDeployment, env: NodeJS.ProcessEnv, intervalMs: number): CollectionRead {
  const manifest = deployment.manifest, deploymentId = manifest.contracts.factory.toLowerCase();
  const images = createImageReader({ chainId: manifest.chainId, identityOrigin: env.FUSION_IDENTITY_ORIGIN, identityDirectory: env.FUSION_IDENTITY_DIRECTORY });
  const provider = rpcProvider(env.LOCAL_BASE_RPC_URL ?? env.BASE_RPC_URL ?? "https://mainnet.base.org");
  const validate = async (collection: FusionCollection): Promise<boolean> => {
    try {
      if ((await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) return false;
      const blocks = new Map<string, string>();
      if (collection.execution.kind === "fork") blocks.set(collection.execution.forkBlock.number, collection.execution.forkBlock.hash);
      if (collection.checkpoint) blocks.set(String(collection.checkpoint.number), collection.checkpoint.hash);
      for (const row of collection.rows) {
        const metrics = [row.valuation.primary, ...row.valuation.alternatives, row.supplyValue,
          ...(row.extension.kind === "fusion" ? [row.extension.backing] : [])];
        for (const metric of metrics) if ((metric.status === "available" || metric.status === "stale") && metric.context.block.kind === "some") {
          const block = metric.context.block.value;
          if (blocks.has(block.number) && blocks.get(block.number) !== block.hash) return false;
          blocks.set(block.number, block.hash);
        }
      }
      const checks = await Promise.all([...blocks].map(async ([number, hash]) => (await provider.getBlock(Number(number)))?.hash === hash));
      return checks.every(Boolean);
    } catch { return false; }
  };
  const validateFusion = (collection: FusionCollection) => withinDeadline(validate(collection), AbortSignal.timeout(1_000), false);
  const create = (execution: ExecutionContext) => {
    const storage = env.CLANKER_INDEX_FILE && env.CLANKER_INDEX_FILE !== ":memory:"
      ? { file: env.CLANKER_INDEX_FILE + ".fusion.sqlite", chainId: manifest.chainId } : undefined;
    const reader = deployment.kind === "deposit"
      ? createFusionReader(deployment.manifest, provider, Date.now, images, storage)
      : createNativeFusionReader(deployment.manifest, provider, Date.now, deployment.approved, images, storage);
    const approvedClanker = deployment.kind === "deposit" && deployment.manifest.executionVersion === 5
      ? approvedVaultClankerAssets(deployment.manifest, execution, provider) : undefined;
    return createAssetCollection([{ deploymentId, chainId: 8453, execution, validateFusion, approvedClanker,
      fusionFreshnessMs: intervalMs + 20_000, fusion: publicRegistry(reader, validateFusion, Date.now, 500, intervalMs) }]);
  };
  const read = manifest.chainId === 8453 ? create({ kind: "source-chain" }) :
    forkScopedCollection({ chainId: manifest.chainId, deploymentBlock: manifest.deploymentBlock, deploymentId }, async () => {
      const indexed = deployment.kind === "deposit" && deployment.manifest.executionVersion === 5 &&
        deployment.manifest.routePolicyVersion === 1;
      const [network, origin, pin] = await Promise.all([provider.getNetwork(), provider.getBlock(manifest.deploymentBlock),
        indexed ? provider.getBlock(indexedFork.number) : undefined]);
      if (!origin || (indexed && pin?.hash !== indexedFork.hash)) return;
      return { chainId: network.chainId, number: origin.number, hash: origin.hash,
        ...(indexed && { sourceBlock: indexedForkBlock }) };
    }, create);
  return activeRegistry(read, deploymentId);
}

/** Only configured factories acquire an RPC client, registry or cache. */
export function createConfiguredCollection(env: NodeJS.ProcessEnv = process.env): CollectionRead {
  const interval = valuationInterval(env.FUSION_VALUATION_INTERVAL_MS);
  let initialize: ReturnType<typeof loadReadDeployments> | undefined;
  const readers = new Map<string, CollectionRead>();
  return async (scope, sources, addresses, allowMissingClanker) => {
    if (interval.kind === "error" || scope.chainId !== 8453) return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    let read = readers.get(scope.deploymentId);
    if (!read) {
      const pending = initialize ??= loadReadDeployments(env);
      const configured = await pending;
      if (configured.kind === "error") {
        if (initialize === pending) initialize = undefined;
        return err({ code: "UNSUPPORTED_DEPLOYMENT" });
      }
      const active = configured.value.find(entry => entry.manifest.contracts.factory.toLowerCase() === scope.deploymentId);
      if (!active) return err({ code: "UNSUPPORTED_DEPLOYMENT" });
      read = readers.get(scope.deploymentId) ?? configuredReader(active, env, interval.value);
      readers.set(scope.deploymentId, read);
    }
    return read(scope, sources, addresses, allowMissingClanker);
  };
}

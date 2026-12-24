import { indexedFork, indexedForkBlock, matchesStrategyInstance, isStrategyEndpoint } from "./indexedFork";
import { err, hashSchema, ok, type ExecutionContext, type Result } from "@fusion/catalog-contracts";
import { createAssetCollection, REGISTRY_TTL_MS, type CollectionRead } from "./collection";
import { withinDeadline } from "../deadline";
import { assetsUnavailable } from "./sourceHealth";
import { loadReadDeployments, type DepositDeployment, type ReadDeployment } from "./deployment";
import { createNativeFusionReader } from "./native";
import { projectBasketHistory } from "./basketHistory";
import { createFusionReader, rpcProvider, type FusionCollection, type FusionRead } from "./fusion";
import { createImageReader } from "./images";
import { localRpc } from "../../../packages/fusion-read/src/runtimeConfig";
import { publicRegistry } from "./registration";
import { approvedVaultClankerAssets } from "./approvedVaultAssets";
import { verifyStrategyWiring } from "../../../packages/fusion-read/src/strategyWiring";

type Origin = { chainId: bigint; number: number; hash: string | null; sourceBlock?: typeof indexedForkBlock };
type ConfiguredFork = { hash: string; read: CollectionRead };
// The local node serializes requests with wallet submissions and valuation batches.
const FORK_RPC_TIMEOUT_MS = Number(process.env.RPC_REQUEST_TIMEOUT_MS);

/** Resolve the fork before publishing even provider-only rows. A replacement origin
 * gets a fresh scanner, source cache and valuation cache. In-flight old reads cannot escape. */
export function forkScopedCollection(
  deployment: { chainId: number; deploymentBlock: number; deploymentId: string },
  readOrigin: () => Promise<Origin | undefined>,
  create: (execution: ExecutionContext) => CollectionRead,
  now = Date.now,
  timeoutMs = FORK_RPC_TIMEOUT_MS,
): CollectionRead {
  let current: ConfiguredFork | undefined;
  let probe: Promise<ConfiguredFork | undefined> | undefined;
  let nextProbe = -Infinity;
  async function update() {
    const origin = await withinDeadline(
      readOrigin().catch(() => undefined),
      AbortSignal.timeout(timeoutMs),
      undefined,
    );
    // An inconclusive probe cannot publish or renew the lease. Keep the scanner
    // dormant until a subsequent probe verifies the same execution instance.
    if (!origin) return;
    if (
      origin.chainId !== BigInt(deployment.chainId) ||
      origin.number !== deployment.deploymentBlock ||
      !origin.hash ||
      !hashSchema.safeParse(origin.hash).success
    ) {
      current = undefined;
      return;
    }
    if (current?.hash !== origin.hash) {
      const execution: ExecutionContext = {
        kind: "fork",
        chainId: deployment.chainId,
        sourceChainId: 8453,
        instanceId: deployment.deploymentId + ":" + origin.hash,
        forkBlock: origin.sourceBlock ?? { number: String(origin.number), hash: origin.hash },
      };
      current = { hash: origin.hash, read: create(execution) };
    }
    nextProbe = now() + REGISTRY_TTL_MS;
    return current;
  }
  async function ensureCurrent() {
    if (now() < nextProbe) return current;
    return (probe ??= update().finally(() => {
      probe = undefined;
    }));
  }
  return async (scope, sources, addresses, allowMissingClanker, registry) => {
    if (scope.chainId !== 8453 || scope.deploymentId !== deployment.deploymentId)
      return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    const instance = await ensureCurrent();
    if (!instance) return err(assetsUnavailable(sources ?? ["fusion", "clanker", "stocks"]));
    const result = await instance.read(scope, sources, addresses, allowMissingClanker, registry);
    return instance === (await ensureCurrent()) ? result : err({ code: "STALE_CURSOR" });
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
      if (now() >= activeUntil) {
        scheduled = false;
        return;
      }
      void read(scope, ["fusion"])
        .catch(() => {
          // A rejected adapter (as opposed to a typed read failure) stops the background job.
          activeUntil = 0;
        })
        .finally(() => {
          scheduled = false;
          schedule();
        });
    }, REGISTRY_TTL_MS);
    timer.unref();
  }
  return (requested, sources, addresses, allowMissingClanker, registry) => {
    if (
      requested.chainId === scope.chainId &&
      requested.deploymentId === deploymentId &&
      (!sources || sources.includes("fusion"))
    ) {
      activeUntil = now() + 30_000;
      schedule();
    }
    return read(requested, sources, addresses, allowMissingClanker, registry);
  };
}

/** Explicit operator override; aggressive intervals require a deliberate configuration. */
export function valuationInterval(value: unknown): Result<number, { code: "INVALID_VALUATION_INTERVAL" }> {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return err({ code: "INVALID_VALUATION_INTERVAL" });
  const interval = Number(value);
  return Number.isSafeInteger(interval) && interval >= 15_000 && interval <= 120_000
    ? ok(interval)
    : err({ code: "INVALID_VALUATION_INTERVAL" });
}

function configuredReader(
  deployment: ReadDeployment,
  env: NodeJS.ProcessEnv,
  intervalMs: number,
  strategy?: Extract<DepositDeployment, { executionVersion: 6 }>,
): CollectionRead {
  const manifest = deployment.manifest,
    deploymentId = manifest.contracts.factory.toLowerCase();
  const endpoint = env.RPC_URL;
  if (!localRpc(endpoint) || manifest.chainId !== 31337 || (strategy && !isStrategyEndpoint(endpoint, env)))
    return async () => err({ code: "UNSUPPORTED_DEPLOYMENT" });
  const images = createImageReader({
    chainId: manifest.chainId,
    identityOrigin: env.FUSION_IDENTITY_ORIGIN,
    identityDirectory: env.FUSION_IDENTITY_DIRECTORY,
  });
  const provider = rpcProvider(endpoint, FORK_RPC_TIMEOUT_MS);
  const validate = async (collection: FusionCollection, requireHead: boolean): Promise<boolean> => {
    try {
      if ((await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) return false;
      const blocks = new Map<string, string>();
      if (collection.execution.kind === "fork")
        blocks.set(collection.execution.forkBlock.number, collection.execution.forkBlock.hash);
      if (collection.checkpoint) {
        // A canonical cached block can still predate a newly mined registration.
        blocks.set(requireHead ? "latest" : String(collection.checkpoint.number), collection.checkpoint.hash);
      }
      for (const row of collection.rows) {
        const metrics = [
          row.valuation.primary,
          ...row.valuation.alternatives,
          row.supplyValue,
          ...(row.extension.kind === "fusion" ? [row.extension.backing] : []),
        ];
        for (const metric of metrics)
          if ((metric.status === "available" || metric.status === "stale") && metric.context.block.kind === "some") {
            const block = metric.context.block.value;
            if (blocks.has(block.number) && blocks.get(block.number) !== block.hash) return false;
            blocks.set(block.number, block.hash);
          }
      }
      const checks = await Promise.all(
        [...blocks].map(
          async ([number, hash]) =>
            (await provider.getBlock(number === "latest" ? "latest" : Number(number)))?.hash === hash,
        ),
      );
      return checks.every(Boolean);
    } catch {
      return false;
    }
  };
  const validateFusion = (collection: FusionCollection, requireHead = false) =>
    withinDeadline(validate(collection, requireHead), AbortSignal.timeout(FORK_RPC_TIMEOUT_MS), false);
  const create = (execution: ExecutionContext) => {
    const storage =
      env.CLANKER_INDEX_FILE && env.CLANKER_INDEX_FILE !== ":memory:"
        ? {
            file: env.CLANKER_INDEX_FILE + ".fusion.sqlite",
            chainId: manifest.chainId,
            instanceId: execution.kind === "fork" ? execution.instanceId : undefined,
          }
        : undefined;
    const reader =
      deployment.kind === "deposit"
        ? createFusionReader(deployment.manifest, provider, Date.now, images, storage)
        : createNativeFusionReader(deployment.manifest, provider, Date.now, deployment.approved, images, storage);
    const sampled: FusionRead = async (signal, phase, priority) => {
      const result = await reader(signal, phase, priority);
      if (
        phase !== "metrics" ||
        result.kind === "error" ||
        deployment.kind !== "deposit" ||
        deployment.manifest.executionVersion !== 6
      )
        return result;
      return ok(await projectBasketHistory(result.value, deployment.manifest, provider, env));
    };
    const approvedClanker =
      deployment.kind === "deposit" && deployment.manifest.issuanceModel === "clanker-vault"
        ? approvedVaultClankerAssets(deployment.manifest, execution, provider)
        : undefined;
    const requiresRouteProbe =
      deployment.kind === "deposit" &&
      deployment.manifest.issuanceModel === "clanker-vault" &&
      deployment.manifest.routePolicyVersion === 1;
    return createAssetCollection([
      {
        requiresRouteProbe,
        deploymentId,
        chainId: 8453,
        execution,
        validateFusion,
        approvedClanker,
        fusionFreshnessMs: intervalMs + 20_000,
        fusion: publicRegistry(sampled, validateFusion, Date.now, 500, intervalMs),
      },
    ]);
  };
  const read = forkScopedCollection(
    { chainId: manifest.chainId, deploymentBlock: manifest.deploymentBlock, deploymentId },
    async () => {
      const indexed =
        deployment.kind === "deposit" &&
        deployment.manifest.issuanceModel === "clanker-vault" &&
        deployment.manifest.routePolicyVersion === 1;
      const [network, origin, pin] = await Promise.all([
        provider.getNetwork(),
        provider.getBlock(manifest.deploymentBlock),
        provider.getBlock(indexedFork.number),
      ]);
      if (!origin || pin?.hash !== indexedFork.hash) return;
      if (strategy) {
        if (!(await matchesStrategyInstance(provider, strategy.instance))) return;
        const head = await provider.getBlock("latest");
        if (!head?.hash) return;
        await verifyStrategyWiring(provider, strategy, head.number);
        if ((await provider.getBlock(head.number))?.hash !== head.hash) return;
      }
      return {
        chainId: network.chainId,
        number: origin.number,
        hash: origin.hash,
        ...(indexed && { sourceBlock: indexedForkBlock }),
      };
    },
    create,
  );
  return activeRegistry(read, deploymentId);
}

/** Only configured factories acquire an RPC client, registry or cache. */
export function createConfiguredCollection(env: NodeJS.ProcessEnv = process.env): CollectionRead {
  const interval = valuationInterval(env.FUSION_VALUATION_INTERVAL_MS);
  let initialize: ReturnType<typeof loadReadDeployments> | undefined;
  const readers = new Map<string, CollectionRead>();
  return async (scope, sources, addresses, allowMissingClanker, registry) => {
    if (interval.kind === "error" || scope.chainId !== 8453) return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    let read = readers.get(scope.deploymentId);
    if (!read) {
      const pending = (initialize ??= loadReadDeployments(env));
      const configured = await pending;
      if (configured.kind === "error") {
        if (initialize === pending) initialize = undefined;
        return err({ code: "UNSUPPORTED_DEPLOYMENT" });
      }
      const active = configured.value.find(
        (entry) => entry.manifest.contracts.factory.toLowerCase() === scope.deploymentId,
      );
      if (!active) return err({ code: "UNSUPPORTED_DEPLOYMENT" });
      // Earlier factory lookups must use the same verified fork as the selected deployment.
      const primary = configured.value.find((entry) => entry.kind === "deposit")?.manifest;
      read =
        readers.get(scope.deploymentId) ??
        configuredReader(active, env, interval.value, primary?.executionVersion === 6 ? primary : undefined);
      readers.set(scope.deploymentId, read);
    }
    return read(scope, sources, addresses, allowMissingClanker, registry);
  };
}

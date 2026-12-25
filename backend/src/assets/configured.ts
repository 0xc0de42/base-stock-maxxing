import { pinnedBlock, matchesStrategyInstance, isStrategyEndpoint } from "./indexedFork";
import { err, hashSchema, none, ok, some, type ExecutionContext, type Option } from "@fusion/catalog-contracts";
import { createProviderReader } from "../catalog/providers";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID } from "../config/constants";
import type { BackendEnv } from "../config/env";
import type { Logger } from "../config/logger";
import { createAssetCollection, REGISTRY_TTL_MS, type CollectionRead } from "./collection";
import { withinDeadline } from "../deadline";
import { assetsUnavailable } from "./sourceHealth";
import { loadReadDeployments, type DepositDeployment, type ReadDeployment } from "./deployment";
import { createNativeFusionReader } from "./native";
import { projectBasketHistory } from "./basketHistory";
import { createFusionReader, rpcProvider, type FusionCollection, type FusionRead } from "./fusion";
import { createImageReader } from "./images";
import type { BasePin } from "../../../packages/fusion-read/src/baseFork";
import { localRpc } from "../../../packages/fusion-read/src/runtimeConfig";
import { publicRegistry } from "./registration";
import { approvedVaultClankerAssets } from "./approvedVaultAssets";
import { verifyStrategyWiring } from "../../../packages/fusion-read/src/strategyWiring";

type Origin = { chainId: bigint; number: number; hash: string | null; sourceBlock?: ReturnType<typeof pinnedBlock> };
interface ReaderOptions {
  logger: Logger;
  now?: () => number;
}
type ConfiguredFork = { hash: string; read: CollectionRead };

/** Resolve the fork before publishing even provider-only rows. A replacement origin
 * gets a fresh scanner, source cache and valuation cache. In-flight old reads cannot escape. */
export function forkScopedCollection(
  deployment: { chainId: number; deploymentBlock: number; deploymentId: string; originTimeoutMs: number },
  readOrigin: () => Promise<Option<Origin>>,
  create: (execution: ExecutionContext) => CollectionRead,
  { logger, now = Date.now }: ReaderOptions,
): CollectionRead {
  let current: ConfiguredFork | undefined;
  let probe: Promise<ConfiguredFork | undefined> | undefined;
  let nextProbe = -Infinity;
  async function update() {
    const read = await withinDeadline(
      readOrigin().catch((error: unknown) => {
        logger.warn("catalog.origin.failed", { error });
        return none<Origin>();
      }),
      AbortSignal.timeout(deployment.originTimeoutMs),
      none<Origin>(),
    );
    // An inconclusive probe cannot publish or renew the lease. Keep the scanner
    // dormant until a subsequent probe verifies the same execution instance.
    if (read.kind === "none") return;
    const origin = read.value;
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
        sourceChainId: BASE_CHAIN_ID,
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
    if (scope.chainId !== BASE_CHAIN_ID || scope.deploymentId !== deployment.deploymentId)
      return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    const instance = await ensureCurrent();
    if (!instance) return err(assetsUnavailable(sources ?? ["fusion", "clanker", "stocks"]));
    const result = await instance.read(scope, sources, addresses, allowMissingClanker, registry);
    return instance === (await ensureCurrent()) ? result : err({ code: "STALE_CURSOR" });
  };
}

/** One non-overlapping warm read per active deployment. User reads share the
 * underlying collection's in-flight source promise. Timer reads never renew the lease. */
export function activeRegistry(
  read: CollectionRead,
  deploymentId: string,
  { logger, now = Date.now }: ReaderOptions,
): CollectionRead {
  const scope = { chainId: BASE_CHAIN_ID, deploymentId };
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
        .catch((error: unknown) => {
          logger.error("catalog.registry.warm.failed", { error });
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

function configuredReader(
  deployment: ReadDeployment,
  { config, pin, logger }: { config: BackendEnv; pin: BasePin; logger: Logger },
  strategy?: Extract<DepositDeployment, { executionVersion: 6 }>,
): CollectionRead {
  const manifest = deployment.manifest,
    deploymentId = manifest.contracts.factory.toLowerCase();
  // The local node serializes requests with wallet submissions and valuation batches.
  const { RPC_URL: endpoint, RPC_REQUEST_TIMEOUT_MS: timeoutMs, FUSION_VALUATION_INTERVAL_MS: intervalMs } = config;
  if (!localRpc(endpoint) || manifest.chainId !== ANVIL_CHAIN_ID || (strategy && !isStrategyEndpoint(endpoint, config)))
    return async () => err({ code: "UNSUPPORTED_DEPLOYMENT" });
  const images = createImageReader(
    {
      chainId: manifest.chainId,
      identityOrigin: config.FUSION_IDENTITY_ORIGIN,
      identityDirectory: config.FUSION_IDENTITY_DIRECTORY,
    },
    { logger },
  );
  const provider = rpcProvider(config);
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
    } catch (error) {
      logger.warn("catalog.validation.failed", { error });
      return false;
    }
  };
  const validateFusion = (collection: FusionCollection, requireHead = false) =>
    withinDeadline(validate(collection, requireHead), AbortSignal.timeout(timeoutMs), false);
  const create = (execution: ExecutionContext) => {
    const storage =
      config.CLANKER_INDEX_FILE && config.CLANKER_INDEX_FILE !== ":memory:"
        ? {
            file: config.CLANKER_INDEX_FILE + ".fusion.sqlite",
            chainId: manifest.chainId,
            instanceId: execution.kind === "fork" ? execution.instanceId : undefined,
          }
        : undefined;
    const reader =
      deployment.kind === "deposit"
        ? createFusionReader(deployment.manifest, provider, { pin, logger, images, storage })
        : createNativeFusionReader(deployment.manifest, provider, {
            logger,
            approved: deployment.approved,
            images,
            storage,
          });
    const sampled: FusionRead = async (signal, phase, priority) => {
      const result = await reader(signal, phase, priority);
      if (
        phase !== "metrics" ||
        result.kind === "error" ||
        deployment.kind !== "deposit" ||
        deployment.manifest.executionVersion !== 6
      )
        return result;
      const history = { file: config.FUSION_HISTORY_FILE, logger };
      return ok(await projectBasketHistory(result.value, deployment.manifest, provider, history));
    };
    const approvedClanker =
      deployment.kind === "deposit" && deployment.manifest.issuanceModel === "clanker-vault"
        ? approvedVaultClankerAssets(deployment.manifest, execution, provider)
        : undefined;
    const requiresRouteProbe =
      deployment.kind === "deposit" &&
      deployment.manifest.issuanceModel === "clanker-vault" &&
      deployment.manifest.routePolicyVersion === 1;
    return createAssetCollection(
      [
        {
          requiresRouteProbe,
          deploymentId,
          chainId: BASE_CHAIN_ID,
          execution,
          validateFusion,
          approvedClanker,
          fusionFreshnessMs: intervalMs + 20_000,
          fusion: publicRegistry(sampled, validateFusion, { logger, intervalMs }),
        },
      ],
      createProviderReader(config, logger),
      { logger },
    );
  };
  const read = forkScopedCollection(
    {
      chainId: manifest.chainId,
      deploymentBlock: manifest.deploymentBlock,
      deploymentId,
      originTimeoutMs: timeoutMs,
    },
    async () => {
      const indexed =
        deployment.kind === "deposit" &&
        deployment.manifest.issuanceModel === "clanker-vault" &&
        deployment.manifest.routePolicyVersion === 1;
      const [network, origin, pinned] = await Promise.all([
        provider.getNetwork(),
        provider.getBlock(manifest.deploymentBlock),
        provider.getBlock(pin.blockNumber),
      ]);
      if (!origin || pinned?.hash !== pin.blockHash) return none();
      if (strategy) {
        if (!(await matchesStrategyInstance(provider, strategy.instance))) return none();
        const head = await provider.getBlock("latest");
        if (!head?.hash) return none();
        await verifyStrategyWiring(provider, strategy, head.number);
        if ((await provider.getBlock(head.number))?.hash !== head.hash) return none();
      }
      return some({
        chainId: network.chainId,
        number: origin.number,
        hash: origin.hash,
        ...(indexed && { sourceBlock: pinnedBlock(pin) }),
      });
    },
    create,
    { logger },
  );
  return activeRegistry(read, deploymentId, { logger });
}

/** Only configured factories acquire an RPC client, registry or cache. */
export function createConfiguredCollection(config: BackendEnv, pin: BasePin, logger: Logger): CollectionRead {
  let initialize: ReturnType<typeof loadReadDeployments> | undefined;
  const readers = new Map<string, CollectionRead>();
  return async (scope, sources, addresses, allowMissingClanker, registry) => {
    if (scope.chainId !== BASE_CHAIN_ID) return err({ code: "UNSUPPORTED_DEPLOYMENT" });
    let read = readers.get(scope.deploymentId);
    if (!read) {
      const pending = (initialize ??= loadReadDeployments(config, pin));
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
        configuredReader(active, { config, pin, logger }, primary?.executionVersion === 6 ? primary : undefined);
      readers.set(scope.deploymentId, read);
    }
    return read(scope, sources, addresses, allowMissingClanker, registry);
  };
}

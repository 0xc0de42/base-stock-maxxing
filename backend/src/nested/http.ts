import { nestedActionSchema } from "@fusion/catalog-contracts";
import { createNestedCatalogService } from "../assets/nestedCatalog";
import { loadReadDeployments } from "../assets/deployment";
import { isStrategyEndpoint } from "../assets/indexedFork";
import { ANVIL_CHAIN_ID } from "../config/constants";
import type { BackendEnv } from "../config/env";
import type { Logger } from "../config/logger";
import type { BasePin } from "../../../packages/fusion-read/src/baseFork";
import { createSimulator } from "./simulation";

export function nestedOperation(path: string) {
  switch (path) {
    case "/api/v1/nested/catalog":
      return "catalog";
    case "/api/v1/nested/simulate":
      return "simulate";
    default:
      return undefined;
  }
}

type Operation = NonNullable<ReturnType<typeof nestedOperation>>;
const unavailable = { status: 503, body: { code: "UNAVAILABLE" } };

export function createNestedHandler(config: BackendEnv, pin: BasePin, logger: Logger) {
  const catalog = createNestedCatalogService(config, pin, logger);
  let current: { key: string; simulate: ReturnType<typeof createSimulator> } | undefined;

  return async (operation: Operation, input: unknown, signal: AbortSignal) => {
    if (operation === "catalog") return catalog(input);
    const request = nestedActionSchema.safeParse(input);
    if (!request.success) return { status: 400, body: { code: "INVALID_QUERY" } };
    const rpcUrl = config.RPC_URL;
    if (!isStrategyEndpoint(rpcUrl, config) || config.DEMO_INDEXED_PRESET !== "1") return unavailable;
    const deployments = await loadReadDeployments(config, pin);
    if (deployments.kind === "error") return unavailable;
    const selected = deployments.value.find((d) => d.kind === "deposit" && d.manifest.executionVersion === 6);
    if (
      selected?.kind !== "deposit" ||
      selected.manifest.executionVersion !== 6 ||
      selected.manifest.chainId !== ANVIL_CHAIN_ID ||
      selected.manifest.routePolicyVersion !== 1
    )
      return unavailable;
    const { factory, implementation } = selected.manifest.contracts;
    const key = JSON.stringify([rpcUrl, factory, implementation, selected.manifest.deploymentBlock]);
    if (current?.key !== key) {
      current = {
        key,
        simulate: createSimulator({
          rpcUrl,
          factory,
          implementation,
          baseHash: pin.blockHash,
          baseBlock: pin.blockNumber,
        }),
      };
    }
    const body = await current.simulate(request.data, AbortSignal.any([signal, AbortSignal.timeout(40_000)]));
    return { status: 200, body };
  };
}

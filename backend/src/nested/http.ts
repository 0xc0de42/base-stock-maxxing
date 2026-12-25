import { nestedActionSchema } from "@fusion/catalog-contracts";
import { createNestedCatalogService } from "../assets/nestedCatalog";
import { loadDepositDeployment } from "../assets/deployment";
import { acceptsEndpoint } from "../assets/indexedFork";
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
    const loaded = await loadDepositDeployment(config, pin);
    if (loaded.kind === "error") return unavailable;
    const manifest = loaded.value;
    if (
      manifest.issuanceModel !== "clanker-vault" ||
      manifest.routePolicyVersion !== 1 ||
      !acceptsEndpoint(manifest, rpcUrl, config)
    )
      return unavailable;
    const { executionVersion, deploymentBlock } = manifest;
    const { factory, implementation } = manifest.contracts;
    const key = JSON.stringify([rpcUrl, executionVersion, factory, implementation, deploymentBlock]);
    if (current?.key !== key) {
      current = {
        key,
        simulate: createSimulator({
          rpcUrl,
          executionVersion,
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

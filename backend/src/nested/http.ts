import { nestedActionSchema } from "@fusion/catalog-contracts";
import { createNestedCatalogService } from "../assets/nestedCatalog";
import { loadReadDeployments } from "../assets/deployment";
import { indexedFork, isStrategyEndpoint } from "../assets/indexedFork";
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

export function createNestedHandler(env: NodeJS.ProcessEnv = process.env) {
  const catalog = createNestedCatalogService(env);
  let current: { key: string; simulate: ReturnType<typeof createSimulator> } | undefined;

  return async (operation: Operation, input: unknown, signal: AbortSignal) => {
    if (operation === "catalog") return catalog(input);
    const request = nestedActionSchema.safeParse(input);
    if (!request.success) return { status: 400, body: { code: "INVALID_QUERY" } };
    const rpcUrl = env.RPC_URL;
    if (!rpcUrl || !isStrategyEndpoint(rpcUrl, env) || env.DEMO_INDEXED_PRESET !== "1") return unavailable;
    const deployments = await loadReadDeployments(env);
    if (deployments.kind === "error") return unavailable;
    const selected = deployments.value.find((d) => d.kind === "deposit" && d.manifest.executionVersion === 6);
    if (
      selected?.kind !== "deposit" ||
      selected.manifest.executionVersion !== 6 ||
      selected.manifest.chainId !== 31337 ||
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
          baseHash: indexedFork.hash,
          baseBlock: indexedFork.number,
        }),
      };
    }
    const body = await current.simulate(request.data, AbortSignal.any([signal, AbortSignal.timeout(40_000)]));
    return { status: 200, body };
  };
}

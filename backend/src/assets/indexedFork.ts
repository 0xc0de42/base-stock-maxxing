import { hashSchema } from "@fusion/catalog-contracts";
import type { JsonRpcProvider } from "ethers";
import { z } from "zod";
import { baseFork } from "../../../packages/fusion-read/src/baseFork";
import type { BackendEnv } from "../config/env";

// The Base snapshot predates the local vault deployment. Its hash and number
// remain constant through restarts of the same checkpoint.
const fork = baseFork();
export const indexedFork = { number: fork.blockNumber, hash: fork.blockHash };
export const indexedForkBlock = { number: String(indexedFork.number), hash: indexedFork.hash };

export const strategyRpc = "http://127.0.0.1:18546";
export function isStrategyEndpoint(
  endpoint: string,
  config: Pick<BackendEnv, "DEMO_INDEXED_PRESET" | "FUSION_BASE_FORK_FILE">,
): boolean {
  const preset = config.DEMO_INDEXED_PRESET === "1" && config.FUSION_BASE_FORK_FILE === "/demo/fork.json";
  return (
    endpoint === strategyRpc ||
    endpoint === strategyRpc + "/" ||
    (preset && /^http:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(endpoint))
  );
}
const metadata = z.object({ chainId: z.literal(31337), instanceId: hashSchema });
export async function matchesStrategyInstance(provider: JsonRpcProvider, instance?: string): Promise<boolean> {
  if (instance === undefined) return true;
  const response: unknown = await provider.send("anvil_metadata", []);
  const parsed = metadata.safeParse(response);
  return parsed.success && parsed.data.instanceId.toLowerCase() === instance;
}

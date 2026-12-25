import { hashSchema } from "@fusion/catalog-contracts";
import type { JsonRpcProvider } from "ethers";
import { z } from "zod";
import type { BasePin } from "../../../packages/fusion-read/src/baseFork";
import { localRpc } from "../../../packages/fusion-read/src/runtimeConfig";
import { ANVIL_CHAIN_ID, STRATEGY_RPC } from "../config/constants";
import type { BackendEnv } from "../config/env";
import type { ForkedVaultDeployment } from "./deployment";

/** The pin as a block reference. The Base snapshot predates the local vault deployment. Its hash and number
 * remain constant through restarts of the same checkpoint. */
export function pinnedBlock(pin: BasePin): { number: string; hash: string } {
  return { number: String(pin.blockNumber), hash: pin.blockHash };
}

export function isStrategyEndpoint(
  endpoint: string,
  config: Pick<BackendEnv, "DEMO_INDEXED_PRESET" | "FUSION_BASE_FORK_FILE">,
): boolean {
  const preset = config.DEMO_INDEXED_PRESET === "1" && config.FUSION_BASE_FORK_FILE === "/demo/fork.json";
  return (
    endpoint === STRATEGY_RPC ||
    endpoint === STRATEGY_RPC + "/" ||
    (preset && /^http:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(endpoint))
  );
}
/** Where a deployment may be read. The plain vault may use any local RPC, because its readers verify the pin and the
 * wiring there. Version 6 also needs its own port or the preset. */
export function acceptsEndpoint(
  manifest: ForkedVaultDeployment,
  endpoint: string,
  config: Parameters<typeof isStrategyEndpoint>[1],
): boolean {
  return localRpc(endpoint) && (manifest.executionVersion !== 6 || isStrategyEndpoint(endpoint, config));
}
const metadata = z.object({ chainId: z.literal(ANVIL_CHAIN_ID), instanceId: hashSchema });
/** A deployment file without an instance id passes, because the id changes with each restart of a saved chain. */
export async function matchesForkInstance(provider: JsonRpcProvider, instance?: string): Promise<boolean> {
  if (instance === undefined) return true;
  const response: unknown = await provider.send("anvil_metadata", []);
  const parsed = metadata.safeParse(response);
  return parsed.success && parsed.data.instanceId.toLowerCase() === instance;
}

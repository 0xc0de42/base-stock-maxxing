import { hashSchema } from "@fusion/catalog-contracts";
import type { JsonRpcProvider } from "ethers";
import { z } from "zod";
import type { BasePin } from "../../../packages/fusion-read/src/baseFork";
import { ANVIL_CHAIN_ID } from "../config/constants";

/** The pin as a block reference. The Base snapshot predates the local vault deployment. Its hash and number
 * remain constant through restarts of the same checkpoint. */
export function pinnedBlock(pin: BasePin): { number: string; hash: string } {
  return { number: String(pin.blockNumber), hash: pin.blockHash };
}

const metadata = z.object({ chainId: z.literal(ANVIL_CHAIN_ID), instanceId: hashSchema });
/** A deployment file without an instance id passes, because the id changes with each restart of a saved chain. */
export async function matchesForkInstance(provider: JsonRpcProvider, instance?: string): Promise<boolean> {
  if (instance === undefined) return true;
  const response: unknown = await provider.send("anvil_metadata", []);
  const parsed = metadata.safeParse(response);
  return parsed.success && parsed.data.instanceId.toLowerCase() === instance;
}

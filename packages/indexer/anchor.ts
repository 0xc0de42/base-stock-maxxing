import { err, ok, type Result } from "@fusion/catalog-contracts";
import { createPublicClient, http } from "viem";
import type { IndexerSettings } from "./settings.js";

export type AnchorError = {
  code: "FACTORY_CHAIN_MISMATCH" | "FACTORY_ANCHOR_MISMATCH" | "FACTORY_ANCHOR_UNAVAILABLE";
};

// Ponder only warns about a mismatched RPC chain. Check the deployment
// independently before it can open or resume the physical schema.
export async function verifyAnchor(
  settings: Pick<IndexerSettings, "rpcUrl" | "startBlock" | "anchorHash">,
): Promise<Result<void, AnchorError>> {
  const client = createPublicClient({ transport: http(settings.rpcUrl, { timeout: 5_000, retryCount: 0 }) });
  try {
    if ((await client.getChainId()) !== 31337) return err({ code: "FACTORY_CHAIN_MISMATCH" });
    const block = await client.getBlock({ blockNumber: BigInt(settings.startBlock) });
    if (block.number !== BigInt(settings.startBlock) || block.hash !== settings.anchorHash) {
      return err({ code: "FACTORY_ANCHOR_MISMATCH" });
    }
    return ok(undefined);
  } catch {
    return err({ code: "FACTORY_ANCHOR_UNAVAILABLE" });
  }
}

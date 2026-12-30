import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

const temporarilyUnavailable = z.object({
  info: z.object({ responseStatus: z.literal("502 Bad Gateway") }),
});

type BlockReader = { getBlock(height: number): Promise<{ hash: string | null } | null> };

// The public reader may trail a newly mined seed batch. Only retry this
// specific read. A conflicting hash must stop the batch immediately.
export async function checkAppBlock(
  app: BlockReader,
  head: { number: number; hash: string | null },
  signal?: AbortSignal,
): Promise<Result<true, "APP_BLOCK_UNAVAILABLE" | "APP_FORK_MISMATCH">> {
  for (let attempt = 0; attempt < 30; attempt++) {
    signal?.throwIfAborted();
    if (attempt) await delay(1000, undefined, { signal });
    try {
      const block = await app.getBlock(head.number);
      if (block) return head.hash && block.hash === head.hash ? ok(true) : err("APP_FORK_MISMATCH");
    } catch (cause) {
      if (!temporarilyUnavailable.safeParse(cause).success) throw cause;
    }
  }
  return err("APP_BLOCK_UNAVAILABLE");
}

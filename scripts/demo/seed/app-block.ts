import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

const temporarilyUnavailable = z.object({
  info: z.object({ responseStatus: z.string().regex(/^(502|503|504)\b/) }),
});

type BlockReader = { getBlock(height: number): Promise<{ hash: string | null } | null> };
export type AppBlockError = { code: "APP_BLOCK_UNAVAILABLE" | "APP_FORK_MISMATCH"; height: number };

// Retry only the same read. Missing hashes cannot prove a fork conflict.
export async function checkAppBlock(
  app: BlockReader,
  head: { number: number; hash: string | null },
  signal?: AbortSignal,
): Promise<Result<void, AppBlockError>> {
  const height = head.number;
  signal?.throwIfAborted();
  if (!head.hash) return err({ code: "APP_BLOCK_UNAVAILABLE", height });
  for (let attempt = 0; attempt < 30; attempt++) {
    if (attempt) await delay(1000, undefined, { signal });
    try {
      const block = await app.getBlock(height);
      if (block?.hash) return block.hash === head.hash ? ok(undefined) : err({ code: "APP_FORK_MISMATCH", height });
    } catch (cause) {
      if (!temporarilyUnavailable.safeParse(cause).success) throw cause;
    }
  }
  return err({ code: "APP_BLOCK_UNAVAILABLE", height });
}

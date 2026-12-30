import { setTimeout as wait } from "node:timers/promises";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";

const weights = { eth_chainId: 20, eth_getLogs: 60, eth_getBlockByNumber: 20, eth_getBlockReceipts: 20, eth_call: 26 };
type Failure = { code: "ARCHIVE_UNAVAILABLE" };
export type Request = (method: keyof typeof weights, params: readonly unknown[]) => Promise<Result<unknown, Failure>>;

const response = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.int(),
  result: z.unknown().optional(),
  error: z.object({ code: z.int() }).optional(),
});

// Share one budget across Ponder reads, receipt proofs and optional metadata.
// A local test chain keeps the concurrency cap without external provider pacing.
export function archive(url: string): Request {
  const paced = new URL(url).protocol === "https:";
  let active = 0;
  let next = 0;
  let id = 0;
  const queue: (() => void)[] = [];
  return async (method, params) => {
    if (active === 4) await new Promise<void>((resolve) => queue.push(resolve));
    else active++;
    const failure = err({ code: "ARCHIVE_UNAVAILABLE" } as const);
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (paced) {
          const at = Math.max(next, Date.now());
          next = at + Math.ceil((weights[method] * 1000) / 180);
          if (at > Date.now()) await wait(at - Date.now());
        }
        const current = ++id;
        const result = await fetch(url, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: current, method, params }),
        });
        if (!result.ok) {
          await result.body?.cancel();
          if (result.status !== 429 && result.status < 500) return failure;
        } else {
          const data = response.safeParse(await result.json());
          if (!data.success || data.data.id !== current) return failure;
          if (!data.data.error) return data.data.result === undefined ? failure : ok(data.data.result);
          if (data.data.error.code !== 429) return failure;
        }
        await wait(300 * 2 ** attempt + Math.random() * 250);
      }
      return failure;
    } catch {
      return failure;
    } finally {
      const release = queue.shift();
      if (release) release();
      else active--;
    }
  };
}

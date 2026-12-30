import { z } from "zod";
import { err, ok, type NestedSimulationError, type Result } from "@fusion/catalog-contracts";

export type Proof<T> = Result<T, NestedSimulationError>;
export const failure = (code: NestedSimulationError["code"]): Proof<never> => err({ code });
const envelope = z.object({ id: z.literal(1), jsonrpc: z.literal("2.0"), result: z.json() });
const rpcError = z.object({ error: z.object({ code: z.int(), message: z.string() }) });
const methods = ["eth_chainId", "eth_getBlockByNumber", "debug_traceCall", "eth_call"] as const;
export type Rpc = (method: (typeof methods)[number], params: unknown[]) => Promise<Proof<unknown>>;

export function readRpc(url: string, signal: AbortSignal): Rpc {
  let remaining = 8 * 1024 * 1024;
  return async (method, params) => {
    try {
      const response = await fetch(url, {
        method: "POST",
        signal,
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return failure("RPC_UNAVAILABLE");
      }
      // One byte budget is shared by every call of this simulation, including
      // concurrent ones, so it is charged chunk by chunk rather than per body.
      const decoder = new TextDecoder();
      let body = "";
      for await (const bytes of response.body) {
        remaining -= bytes.length;
        if (remaining < 0) return failure("RESPONSE_LIMIT");
        body += decoder.decode(bytes, { stream: true });
      }
      const raw: unknown = JSON.parse(body + decoder.decode());
      const parsed = envelope.safeParse(raw);
      if (!parsed.success) {
        const error = rpcError.safeParse(raw).data?.error;
        if (!error) return failure("INCOMPLETE");
        if (error.code === -32601 || error.code === -32602) return failure("UNSUPPORTED");
        if (/timed? ?out/i.test(error.message)) return failure("TIMEOUT");
        if (/out of gas/i.test(error.message)) return failure("GAS_LIMIT");
        if (/revert/i.test(error.message)) return failure("REVERTED");
        return failure("RPC_UNAVAILABLE");
      }
      return ok(parsed.data.result);
    } catch (cause) {
      if (signal.aborted) return failure(signal.reason?.name === "TimeoutError" ? "TIMEOUT" : "CANCELLED");
      return failure(cause instanceof SyntaxError ? "INCOMPLETE" : "RPC_UNAVAILABLE");
    }
  };
}

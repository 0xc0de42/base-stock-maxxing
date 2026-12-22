/** Read-only readiness for the disposable native Clanker fixture. */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import pin from "../../contracts/config/base-fork.json" with { type: "json" };

const origin = "http://127.0.0.1:3102";
const wallet = "http://127.0.0.1:18545";
const configuration = z.object({
  configured: z.literal(true),
  venue: z.literal("clanker"),
  localWalletRpc: z.literal(wallet),
  manifest: z.object({
    schemaVersion: z.literal(1),
    venue: z.literal("clanker"),
    chainId: z.literal(31337),
    deploymentBlock: z.number().int().min(pin.blockNumber + 1),
  }),
});
const block = z.object({
  number: z.string().regex(/^0x[0-9a-f]+$/i),
  hash: z.string().regex(/^0x[0-9a-f]{64}$/i),
});
const envelope = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.unknown() });
type ReadinessError = "NATIVE_CONFIG_INVALID" | "LOCAL_CHAIN_MISMATCH" | "APP_BLOCK_MISMATCH" | "READINESS_UNAVAILABLE";

export async function nativeReadiness(fetcher: typeof fetch = fetch): Promise<Result<true, ReadinessError>> {
  const signal = AbortSignal.timeout(10000);
  async function read(endpoint: string, method: string, params: unknown[]) {
    const response = await fetcher(endpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      redirect: "error", signal,
    });
    if (!response.ok) return undefined;
    const parsed = envelope.safeParse(await response.json());
    return parsed.success ? parsed.data.result : undefined;
  }
  try {
    const response = await fetcher(origin + "/api/config", { redirect: "error", signal });
    if (!response.ok || !configuration.safeParse(await response.json()).success)
      return err("NATIVE_CONFIG_INVALID");
    if (await read(wallet, "eth_chainId", []) !== "0x7a69") return err("LOCAL_CHAIN_MISMATCH");
    const head = block.safeParse(await read(wallet, "eth_getBlockByNumber", ["latest", false]));
    if (!head.success || BigInt(head.data.number) <= BigInt(pin.blockNumber)) return err("APP_BLOCK_MISMATCH");
    const app = block.safeParse(await read(origin + "/api/rpc", "eth_getBlockByNumber", [head.data.number, false]));
    if (!app.success || app.data.number !== head.data.number || app.data.hash !== head.data.hash)
      return err("APP_BLOCK_MISMATCH");
    return ok(true);
  } catch {
    return err("READINESS_UNAVAILABLE");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await nativeReadiness();
  if (result.kind === "error") {
    console.error("native.readiness.failed", result.error);
    process.exitCode = 1;
  }
}

import { configuredRpc, loadApplicationDeployment } from "@/src/fusion/live/server/config";
import { limitedJson, jsonResponse } from "@/src/fusion/live/server/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const READ_METHODS = new Set(["eth_chainId", "eth_blockNumber", "eth_getLogs", "eth_call", "eth_getCode", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getBalance", "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getStorageAt", "eth_estimateGas", "eth_feeHistory", "eth_maxPriorityFeePerGas", "eth_gasPrice", "net_version"]);
let inFlight = 0;
let windowStart = 0;
let reads = 0;
function readBudget() {
  const value = Number(process.env.RPC_READS_PER_MINUTE ?? 24000);
  return Number.isSafeInteger(value) && value >= 1000 && value <= 1_000_000 ? value : 24000;
}
export async function POST(request: Request) {
  let active = false;
  try {
    await loadApplicationDeployment();
    const body = await limitedJson(request, 256 * 1024);
    const calls = Array.isArray(body) ? body : [body];
    if (!calls.length || calls.length > 80) throw new Error("RPC batch must contain 1–80 calls.");
    for (const call of calls) {
      if (!call || typeof call !== "object" || call.jsonrpc !== "2.0" || !READ_METHODS.has(call.method) || !Array.isArray(call.params)) throw new Error("Only supported read-only JSON-RPC calls are accepted.");
      if (call.method === "eth_getLogs") {
        const filter = call.params[0];
        if (!filter?.address || !filter.fromBlock || !filter.toBlock || !/^0x[0-9a-f]+$/i.test(filter.fromBlock) || !/^0x[0-9a-f]+$/i.test(filter.toBlock)) throw new Error("Log reads require an address and explicit block range.");
        if (BigInt(filter.toBlock) - BigInt(filter.fromBlock) > 10_000n) throw new Error("Log range exceeds 10,000 blocks.");
      }
    }
    const now = Date.now();
    if (now - windowStart > 60_000) { windowStart = now; reads = 0; }
    if (inFlight >= 12 || reads + calls.length > readBudget()) return jsonResponse({ error: "Read capacity reached. Retry shortly." }, 429);
    reads += calls.length;
    inFlight++; active = true;
    const upstream = await fetch(configuredRpc(), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]), cache: "no-store",
    });
    if (!upstream.ok) return jsonResponse({ error: "RPC provider temporarily unavailable." }, upstream.status === 429 ? 429 : 502);
    return jsonResponse(await upstream.json());
  } catch {
    return jsonResponse({ error: "RPC request rejected or unavailable." }, 400);
  } finally { if (active) inFlight--; }
}

import { err, ok, type Result } from "@fusion/catalog-contracts";
import { configuredRpc, loadApplicationDeployment } from "./config";
import { limitedJson } from "./http";

const READ_METHODS = new Set([
  "eth_chainId", "eth_blockNumber", "eth_getLogs", "eth_call", "eth_getCode",
  "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getBalance", "eth_getTransactionReceipt",
  "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getStorageAt", "eth_estimateGas",
  "eth_feeHistory", "eth_maxPriorityFeePerGas", "eth_gasPrice", "net_version",
]);

type RpcId = string | number | null;
interface ReadCall {
  jsonrpc: "2.0";
  id: RpcId;
  method: string;
  params: unknown[];
}
interface RpcRequest {
  body: string;
  batch: boolean;
  ids: ReadonlySet<RpcId>;
}
type UpstreamFailure = "RPC_TIMEOUT" | "RPC_UNAVAILABLE" | "RPC_CAPACITY";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validId(value: unknown): value is RpcId {
  return value === null || typeof value === "string" || Number.isSafeInteger(value);
}

function validLogFilter(filter: unknown): boolean {
  if (!record(filter)) return false;
  const { address, fromBlock, toBlock } = filter;
  const addresses: unknown[] = Array.isArray(address) ? address : [address];
  if (!addresses.length || !addresses.every(item => typeof item === "string" && /^0x[0-9a-f]{40}$/i.test(item))) return false;
  if (typeof fromBlock !== "string" || !/^0x[0-9a-f]+$/i.test(fromBlock)
    || typeof toBlock !== "string" || !/^0x[0-9a-f]+$/i.test(toBlock)) return false;
  const range = BigInt(toBlock) - BigInt(fromBlock);
  return range >= 0n && range <= 10_000n;
}

export async function readRpcRequest(request: Request): Promise<Result<RpcRequest, "INVALID_REQUEST">> {
  let body: unknown;
  try {
    body = await limitedJson(request, 256 * 1024);
  } catch {
    return err("INVALID_REQUEST");
  }
  const calls: unknown[] = Array.isArray(body) ? body : [body];
  if (!calls.length || calls.length > 80) return err("INVALID_REQUEST");
  const ids = new Set<RpcId>();
  const reads: ReadCall[] = [];
  for (const call of calls) {
    if (!record(call) || call.jsonrpc !== "2.0" || !validId(call.id) || ids.has(call.id)
      || typeof call.method !== "string" || !READ_METHODS.has(call.method) || !Array.isArray(call.params)
      || (call.method === "eth_getLogs" && !validLogFilter(call.params[0]))) return err("INVALID_REQUEST");
    ids.add(call.id);
    // Only send the fields checked here, regardless of how the node handles extra keys.
    reads.push({ jsonrpc: "2.0", id: call.id, method: call.method, params: call.params });
  }
  const batch = Array.isArray(body);
  try {
    return ok({ body: JSON.stringify(batch ? reads : reads[0]), batch, ids });
  } catch {
    return err("INVALID_REQUEST");
  }
}

// Batch replies can arrive in any order. A null result (e.g. pending receipt) is valid.
function matchesResponse(request: RpcRequest, body: unknown): boolean {
  if (Array.isArray(body) !== request.batch) return false;
  const replies: unknown[] = Array.isArray(body) ? body : [body];
  if (replies.length !== request.ids.size) return false;
  const pending = new Set(request.ids);
  for (const reply of replies) {
    if (!record(reply) || reply.jsonrpc !== "2.0" || !validId(reply.id) || !pending.delete(reply.id)) return false;
    if (("result" in reply) === ("error" in reply)) return false;
    if ("error" in reply && (!record(reply.error) || !Number.isInteger(reply.error.code)
      || typeof reply.error.message !== "string")) return false;
  }
  return true;
}

function timeoutMs(): number {
  const value = Number(process.env.RPC_REQUEST_TIMEOUT_MS);
  return Number.isSafeInteger(value) && value > 0 && value <= 120_000 ? value : 25_000;
}

function transportTimeout(error: unknown): boolean {
  if (!record(error)) return false;
  if (error.name === "TimeoutError") return true;
  const { code } = record(error.cause) ? error.cause : error;
  return code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT"
    || code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT";
}

export async function forwardRpc(request: RpcRequest, client: AbortSignal): Promise<Result<unknown, UpstreamFailure>> {
  let url: string;
  try {
    await loadApplicationDeployment();
    url = configuredRpc();
  } catch {
    return err("RPC_UNAVAILABLE");
  }

  const deadline = AbortSignal.timeout(timeoutMs());
  try {
    const response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: request.body,
      signal: AbortSignal.any([client, deadline]), cache: "no-store", redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) return err("RPC_CAPACITY");
      if (response.status === 408 || response.status === 504) return err("RPC_TIMEOUT");
      return err("RPC_UNAVAILABLE");
    }
    const body: unknown = await response.json();
    return matchesResponse(request, body) ? ok(body) : err("RPC_UNAVAILABLE");
  } catch (error) {
    return err(deadline.aborted || transportTimeout(error) ? "RPC_TIMEOUT" : "RPC_UNAVAILABLE");
  }
}

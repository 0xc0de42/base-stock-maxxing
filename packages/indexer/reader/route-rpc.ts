import { err, ok, type Result } from "@fusion/catalog-contracts";
import {
  BaseError,
  RpcRequestError,
  concatHex,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  isHex,
  size,
  toFunctionSelector,
  toHex,
  type AbiFunction,
  type Address,
  type DecodeAbiParametersReturnType,
  type Hex,
} from "viem";
import { aggregate, chainCheck, decodeAggregate } from "./multicall.js";
import { multicall3, type Fetcher, type VerifiedHead } from "./verification.js";
import type { ReaderConfig } from "./manifest.js";

type ReadError = { code: "RPC_FAILURE" | "REVERTED" };
type Read<T> = Result<T, ReadError>;
const missing = err({ code: "RPC_FAILURE" } as const);
const reverted = err({ code: "REVERTED" } as const);

type Call = { target: Address; callData: Hex; outputs: AbiFunction["outputs"] };
type Values<T extends readonly Call[]> = { [K in keyof T]: DecodeAbiParametersReturnType<T[K]["outputs"]> };

export function call<const F extends AbiFunction>(
  target: Address,
  method: F,
  ...args: Parameters<typeof encodeAbiParameters<F["inputs"]>>[1]
): Omit<Call, "outputs"> & { outputs: F["outputs"] } {
  const callData = concatHex([toFunctionSelector(method), encodeAbiParameters(method.inputs, args)]);
  return { target, callData, outputs: method.outputs };
}

function decode(outputs: Call["outputs"], data: Hex): Read<readonly unknown[]> {
  try {
    const values = decodeAbiParameters(outputs, data);
    return encodeAbiParameters(outputs, values) === data.toLowerCase() ? ok(values) : missing;
  } catch {
    return missing;
  }
}

export interface RouteMetrics {
  structural: number;
  validation: number;
  quotes: number;
  simulations: number;
  writes: number;
}

// Private calls are constructed exclusively by the policy-1 adapter. Only
// compatible reads use Multicall3. Never batch a quote or a verifier call.
export function routeRpc(
  config: ReaderConfig,
  head: VerifiedHead,
  fetchFn: Fetcher,
  metrics: RouteMetrics,
  structural = new Map<string, Hex>(),
) {
  const rpc = http(config.rpcUrl, {
    methods: { include: ["eth_getCode", "eth_call"] },
    retryCount: 0,
    timeout: 3000,
    maxResponseBodySize: 65_536,
    fetchFn,
    fetchOptions: { redirect: "error", credentials: "omit" },
  })({});
  const at = { blockHash: head.hash, requireCanonical: true };
  const validation = new Map<string, Hex>();

  async function invoke(target: Address, data: Hex, from?: Address): Promise<Read<Hex>> {
    if (size(data) > 12_288) return missing;
    try {
      const result: unknown = await rpc.request({
        method: "eth_call",
        params: [{ to: target, data, gas: toHex(4_000_000), from }, at],
      });
      return isHex(result) && result.length % 2 === 0 ? ok(result) : missing;
    } catch (cause) {
      const reason = cause instanceof BaseError ? cause.walk((error) => error instanceof RpcRequestError) : cause;
      return reason instanceof RpcRequestError && reason.code === 3 ? reverted : missing;
    }
  }

  async function code(token: Address): Promise<Read<boolean>> {
    metrics.validation++;
    try {
      const raw: unknown = await rpc.request({ method: "eth_getCode", params: [token, at] });
      return isHex(raw) && raw.length % 2 === 0 ? ok(raw !== "0x") : missing;
    } catch {
      return missing;
    }
  }

  // Preserve ABI order and validate each return value before reusing it. A
  // partially failed group retains its valid entries for a retry at this hash.
  async function batch<const T extends readonly Call[]>(
    kind: "structural" | "validation",
    calls: T,
  ): Promise<Read<Values<T>>>;
  async function batch(
    kind: "structural" | "validation",
    calls: readonly Call[],
  ): Promise<Read<Array<readonly unknown[]>>> {
    const cache = kind === "structural" ? structural : validation;
    if (cache.size + calls.length > 4096) cache.clear();
    const key = (read: Call) => read.target + read.callData;
    const unique = [...new Map(calls.map((read) => [key(read), read])).values()].filter(
      (read) => !cache.has(key(read)),
    );
    if (unique.length > 0) {
      metrics[kind] += unique.length;
      const entries = unique.map(({ target, callData }) => ({ target, callData, allowFailure: true }));
      const result = await invoke(multicall3, encodeFunctionData({ ...aggregate, args: [[chainCheck, ...entries]] }));
      if (result.kind === "error") return missing;
      const parsed = decodeAggregate(result.value, unique.length);
      if (parsed.kind === "error") return missing;
      for (const [i, entry] of parsed.value.entries()) {
        const read = unique[i];
        if (entry.success && decode(read.outputs, entry.returnData).kind === "ok") {
          cache.set(key(read), entry.returnData);
        }
      }
    }
    const rows: Array<readonly unknown[]> = [];
    for (const read of calls) {
      const raw = cache.get(key(read));
      if (!raw) return missing;
      const row = decode(read.outputs, raw);
      if (row.kind === "error") return row;
      rows.push(row.value);
    }
    return ok(rows);
  }

  async function direct<const T extends Call>(
    read: T,
    from?: Address,
  ): Promise<Read<DecodeAbiParametersReturnType<T["outputs"]>>>;
  async function direct(read: Call, from?: Address): Promise<Read<readonly unknown[]>> {
    if (from) metrics.simulations++;
    else metrics.quotes++;
    const result = await invoke(read.target, read.callData, from);
    return result.kind === "error" ? result : decode(read.outputs, result.value);
  }
  return { batch, direct, code };
}
export type RouteRpc = ReturnType<typeof routeRpc>;

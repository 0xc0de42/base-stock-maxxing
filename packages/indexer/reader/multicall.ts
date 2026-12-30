import { err, ok, type Result } from "@fusion/catalog-contracts";
import {
  BaseError,
  decodeFunctionResult,
  encodeFunctionData,
  encodeFunctionResult,
  http,
  HttpRequestError,
  isHex,
  multicall3Abi,
  ResponseBodyTooLargeError,
  RpcRequestError,
  size,
  toHex,
  type Hex,
} from "viem";
import type { ReaderConfig } from "./manifest.js";
import { compile, measurement, type Measurement, type Observation, type ObservationQuery } from "./observations.js";
import { multicall3, timedOut, type Fetcher, type VerifiedHead } from "./verification.js";

export type AggregateError = { code: "INVALID_MULTICALL" | "RPC_TIMEOUT" | "RPC_UNAVAILABLE" | "CHAIN_MISMATCH" };
type Read = { key: string; query: ObservationQuery; call: ReturnType<typeof compile> };
type Entries = readonly { success: boolean; returnData: Hex }[];
export const aggregate = { abi: multicall3Abi, functionName: "aggregate3" } as const;
export const chainCheck = { target: multicall3, allowFailure: false, callData: "0x3408e470" } as const;
const batchSize = 48;
const maxCalldata = 12_288;

// Refuse a wrong count, trailing bytes, overlapping offsets or malformed
// dynamic data. An empty subcall is unavailable, distinct from uint256(0).
export function decodeAggregate(input: unknown, count: number): Result<Entries, AggregateError> {
  const invalid = err({ code: "INVALID_MULTICALL" } as const);
  if (!isHex(input) || input.length > 64_000 || input.length % 2 !== 0) return invalid;
  try {
    const entries = decodeFunctionResult({ ...aggregate, data: input });
    if (entries.length !== count + 1 || encodeFunctionResult({ ...aggregate, result: entries }) !== input.toLowerCase())
      return invalid;
    const [first, ...rows] = entries;
    if (!first?.success || first.returnData !== toHex(31337, { size: 32 })) return err({ code: "CHAIN_MISMATCH" });
    return ok(rows);
  } catch {
    return invalid;
  }
}

function oversized(error: unknown): boolean {
  return (
    error instanceof BaseError &&
    !!error.walk(
      (cause) =>
        cause instanceof ResponseBodyTooLargeError ||
        (cause instanceof HttpRequestError && cause.status === 413) ||
        (cause instanceof RpcRequestError && cause.code === -32005),
    )
  );
}

export function observations(config: ReaderConfig, fetchFn: Fetcher = fetch) {
  const rpc = http(config.rpcUrl, {
    methods: { include: ["eth_call"] },
    retryCount: 0,
    timeout: 3_000,
    maxResponseBodySize: 65_536,
    fetchFn,
    fetchOptions: { redirect: "error", credentials: "omit" },
  })({});
  const executor = config.manifest.sources[0].contracts.executor;
  let previous: { hash: Hex; successful: Map<string, Measurement> } | undefined;

  async function collect(
    head: VerifiedHead,
    queries: readonly ObservationQuery[],
  ): Promise<Result<Observation[], AggregateError>> {
    const deadline = Date.now() + 10_000;
    const values = new Map<string, Measurement>();
    const pending = new Map<string, Read>();
    const inputs = queries.map((query) => {
      const call = compile(query, executor);
      const key = call.target + call.callData;
      const read = { query, call, key };
      const cached = previous?.hash === head.hash ? previous.successful.get(key) : undefined;
      if (cached) values.set(key, cached);
      else pending.set(key, read);
      return read;
    });
    let splits = 6;

    async function batch(reads: Read[]): Promise<Result<void, AggregateError>> {
      if (Date.now() >= deadline) return err({ code: "RPC_TIMEOUT" });
      const data = encodeFunctionData({ ...aggregate, args: [[chainCheck, ...reads.map((entry) => entry.call)]] });
      if (size(data) <= maxCalldata) {
        try {
          const raw: unknown = await rpc.request({
            method: "eth_call",
            params: [
              { to: multicall3, gas: toHex(4_000_000), data },
              { blockHash: head.hash, requireCanonical: true },
            ],
          });
          const rows = decodeAggregate(raw, reads.length);
          if (rows.kind === "error") return rows;
          for (const [i, row] of rows.value.entries()) values.set(reads[i].key, measurement(reads[i].query, row));
          return ok(undefined);
        } catch (cause) {
          if (!oversized(cause)) return err({ code: timedOut(cause) ? "RPC_TIMEOUT" : "RPC_UNAVAILABLE" });
        }
      }
      if (reads.length === 1 || splits === 0) {
        for (const read of reads) values.set(read.key, err({ code: "BATCH_LIMIT" }));
        return ok(undefined);
      }
      splits--;
      const middle = Math.ceil(reads.length / 2);
      const first = await batch(reads.slice(0, middle));
      return first.kind === "error" ? first : batch(reads.slice(middle));
    }

    // One HTTP call at a time, with a single split budget across all groups.
    const unique = [...pending.values()];
    for (let offset = 0; offset < unique.length; offset += batchSize) {
      const checked = await batch(unique.slice(offset, offset + batchSize));
      if (checked.kind === "error") return checked;
    }
    const out: Observation[] = [];
    const successful = new Map<string, Measurement>();
    for (const { key, query, call } of inputs) {
      const value = values.get(key);
      if (!value) return err({ code: "INVALID_MULTICALL" });
      if (value.kind === "ok") successful.set(key, value);
      out.push({ query, source: call.target, value });
    }
    if (inputs.length) previous = { hash: head.hash, successful };
    return ok(out);
  }
  return {
    collect,
    clear: () => {
      previous = undefined;
    },
  };
}

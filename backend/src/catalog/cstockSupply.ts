import { Interface } from "ethers";
import { z } from "zod";
import {
  err,
  hashSchema,
  none,
  ok,
  some,
  type BlockReference,
  type Option,
  type Result,
  type SourceWarning,
} from "@fusion/catalog-contracts";
import { localRpc } from "../../../packages/fusion-read/src/runtimeConfig";
import { ANVIL_CHAIN_ID } from "../config/constants";
import type { RpcRequestSettings } from "../config/env";
import { tryDecode } from "../decode";
import markets from "./cstockPools.json";
import { readBounded } from "../http/body";

const multicall = "0xcA11bde05977b3631167028862bE2a173976CA11";
const abi = new Interface(["function aggregate3((address,bool,bytes)[]) returns ((bool,bytes)[])"]);
const payload = abi.encodeFunctionData("aggregate3", [
  [
    [multicall, false, "0x3408e470"], // getChainId()
    ...markets.pools.map(({ address }) => [address, true, "0x18160ddd"]), // totalSupply()
  ],
]);
const quantity = z.string().regex(/^0x[0-9a-f]{1,16}$/i);
const header = z.object({ number: quantity, hash: hashSchema, timestamp: quantity });
const envelope = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.unknown() });
const failure = (code: SourceWarning["code"]) => err({ source: "stocks" as const, code, retryAtMs: none<number>() });
type Supplies = { block: BlockReference; measuredAtMs: number; fetchedAtMs: number; raw: Map<string, string> };
type Connection = { endpoint: string; fetcher: typeof fetch; signal: AbortSignal };

async function rpc(
  { endpoint, fetcher, signal }: Connection,
  method: string,
  params: unknown[],
): Promise<Result<unknown, SourceWarning>> {
  try {
    if (!localRpc(endpoint)) return failure("SOURCE_UNAVAILABLE");
    const response = await fetcher(endpoint, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    });
    if (!response.ok || !response.body)
      return failure(response.status === 429 ? "SOURCE_RATE_LIMITED" : "SOURCE_UNAVAILABLE");
    const bytes = await readBounded(response.body, 512_000);
    if (bytes.kind === "error") return failure("SOURCE_INVALID_DATA");
    const parsed = envelope.safeParse(JSON.parse(bytes.value.toString("utf8")));
    if (!parsed.success || parsed.data.result == null) return failure("SOURCE_INVALID_DATA");
    return ok(parsed.data.result);
  } catch (e) {
    return failure(e instanceof SyntaxError ? "SOURCE_INVALID_DATA" : "SOURCE_UNAVAILABLE");
  }
}

/** Raw supplies by pool address. None unless the multicall answered for every pool on the expected chain. */
function decodeSupplies(result: string): Option<Map<string, string>> {
  return tryDecode(() => {
    const [entries] = abi.decodeFunctionResult("aggregate3", result);
    if (
      entries.length !== markets.pools.length + 1 ||
      !entries[0][0] ||
      BigInt(entries[0][1]) !== BigInt(ANVIL_CHAIN_ID)
    )
      return none();
    const raw = new Map<string, string>();
    for (const [i, pool] of markets.pools.entries()) {
      const [valid, value] = entries[i + 1];
      if (valid && /^0x[0-9a-f]{64}$/i.test(value)) raw.set(pool.address.toLowerCase(), BigInt(value).toString());
    }
    return some(raw);
  });
}

/** Both requests share one timeout. */
export async function readStockSupply(
  config: RpcRequestSettings,
  fetcher: typeof fetch,
  now: () => number,
): Promise<Result<Supplies, SourceWarning>> {
  const signal = AbortSignal.timeout(config.RPC_REQUEST_TIMEOUT_MS);
  const connection = { endpoint: config.RPC_URL, fetcher, signal };
  const head = await rpc(connection, "eth_getBlockByNumber", ["latest", false]);
  if (head.kind === "error") return head;
  const parsed = header.safeParse(head.value);
  if (!parsed.success) return failure("SOURCE_INVALID_DATA");
  const { number, hash, timestamp } = parsed.data;
  const measuredAtMs = Number(BigInt(timestamp)) * 1000;
  if (!Number.isSafeInteger(measuredAtMs) || measuredAtMs <= 0) return failure("SOURCE_INVALID_DATA");
  const response = await rpc(connection, "eth_call", [
    { to: multicall, data: payload },
    { blockHash: hash, requireCanonical: true },
  ]);
  if (response.kind === "error") return response;
  const raw = typeof response.value === "string" ? decodeSupplies(response.value) : none();
  if (raw.kind === "none") return failure("SOURCE_INVALID_DATA");
  return ok({
    raw: raw.value,
    measuredAtMs,
    fetchedAtMs: now(),
    block: { hash, number: BigInt(number).toString() },
  });
}

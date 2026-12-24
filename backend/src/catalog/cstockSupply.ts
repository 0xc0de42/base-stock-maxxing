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
import listing from "./cstockListing.json";
import { MULTICALL3, multicallAbi } from "./multicall";
import { readBounded } from "../http/body";

const { stocks } = listing;
const payload = multicallAbi.encodeFunctionData("aggregate3", [
  [
    [MULTICALL3, false, "0x3408e470"], // getChainId()
    ...stocks.map(({ address }) => [address, true, "0x18160ddd"]), // totalSupply()
  ],
]);
const quantity = z.string().regex(/^0x[0-9a-f]{1,16}$/i);
const header = z.object({ number: quantity, hash: hashSchema, timestamp: quantity });
const envelope = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.unknown() });
const failure = (code: SourceWarning["code"]) => err({ source: "stocks" as const, code, retryAtMs: none<number>() });
/** `noCode` holds stocks not issued yet at this block. A stock in neither collection had a failed or invalid read. */
type StockSupplies = { raw: Map<string, string>; noCode: Set<string> };
type Supplies = StockSupplies & { block: BlockReference; measuredAtMs: number; fetchedAtMs: number };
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

/** Supplies by stock address. None unless the multicall answered for every listed stock on the expected chain. */
function decodeSupplies(result: string): Option<StockSupplies> {
  return tryDecode(() => {
    const [entries] = multicallAbi.decodeFunctionResult("aggregate3", result);
    if (entries.length !== stocks.length + 1 || !entries[0][0] || BigInt(entries[0][1]) !== BigInt(ANVIL_CHAIN_ID))
      return none();
    const raw = new Map<string, string>(),
      noCode = new Set<string>();
    for (const [i, stock] of stocks.entries()) {
      const [valid, value] = entries[i + 1],
        token = stock.address.toLowerCase();
      if (valid && /^0x[0-9a-f]{64}$/i.test(value)) raw.set(token, BigInt(value).toString());
      // Calling an address without code succeeds and returns nothing.
      else if (valid && value === "0x") noCode.add(token);
    }
    return some({ raw, noCode });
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
    { to: MULTICALL3, data: payload },
    { blockHash: hash, requireCanonical: true },
  ]);
  if (response.kind === "error") return response;
  const supplies = typeof response.value === "string" ? decodeSupplies(response.value) : none();
  if (supplies.kind === "none") return failure("SOURCE_INVALID_DATA");
  return ok({
    ...supplies.value,
    measuredAtMs,
    fetchedAtMs: now(),
    block: { hash, number: BigInt(number).toString() },
  });
}

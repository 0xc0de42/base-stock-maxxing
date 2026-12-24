import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Interface, toBeHex, toQuantity } from "ethers";
import { backendSettings } from "./backend-settings.mts";

const catalog = (file: string) => JSON.parse(readFileSync(new URL("../../backend/src/catalog/" + file, import.meta.url), "utf8"));
export const markets: { usdc: string; pools: {symbol: string; pool: string; address: string}[] } = catalog("cstockPools.json");
export const listedStocks: { symbol: string; address: string }[] = catalog("cstockListing.json").stocks;
const abi = new Interface(["function aggregate3((address,bool,bytes)[]) returns ((bool,bytes)[])"]);
const hash = "0x" + "8".repeat(64);

/** `pairs` and the options that name a stock use the order of cstockPools.json. -1 means no stock. */
export function stockFixture(now = Date.now) {
  const pairs = markets.pools.map((m, i) => ({
    chainId: "base", dexId: "aero", pairAddress: m.pool.toLowerCase(),
    baseToken: { address: m.address.toLowerCase() }, quoteToken: { address: markets.usdc.toLowerCase() },
    priceUsd: "123.45", priceChange: { h24: i === 1 ? 0 : -2.5 }, volume: { h24: i === 1 ? 0 : 10000 },
    marketCap: 9999, fdv: 8888,
  }));
  // Tests may change a pair's pool. It still answers the request for the pool it started with.
  const askedBy = new Map(pairs.map((pair, i) => [pair, markets.pools[i].pool]));
  const requests: string[] = [], batches: string[][] = [];
  const options = { chain: 31337, missingSupply: -1, zeroSupply: -1, noCode: -1, failedMarket: -1, ageSeconds: 0 };
  const is = (index: number, address: string) => markets.pools[index]?.address === address;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "api.dexscreener.com") {
      requests.push("pairs");
      const prefix = "https://api.dexscreener.com/latest/dex/pairs/base/";
      assert(url.href.startsWith(prefix));
      const asked = url.href.slice(prefix.length).split(",");
      assert(asked.length <= 30, "DEX Screener takes at most 30 pairs per request");
      batches.push(asked);
      if (asked.includes(markets.pools[options.failedMarket]?.pool)) return new Response(null, { status: 500 });
      return Response.json({ pairs: pairs.filter(pair => asked.includes(askedBy.get(pair) ?? "")).reverse() });
    }
    assert.equal(url.href, new URL(backendSettings().RPC_URL).href);
    const { method, params } = JSON.parse(String(init?.body));
    requests.push(method);
    const result = (value: unknown) => Response.json({ id: 1, jsonrpc: "2.0", result: value });
    if (method === "eth_getBlockByNumber")
      return result({ number: "0x1234", hash, timestamp: toQuantity(Math.floor(now() / 1000) - options.ageSeconds) });
    assert.equal(method, "eth_call");
    assert.deepEqual(params[1], { blockHash: hash, requireCanonical: true });
    const [calls] = abi.decodeFunctionData("aggregate3", params[0].data);
    assert.equal(calls[0][2], "0x3408e470");
    assert.deepEqual(calls.slice(1).map((c: string[]) => [c[0], c[2]]),
      listedStocks.map(stock => [stock.address, "0x18160ddd"]));
    return result(abi.encodeFunctionResult("aggregate3", [[[true, toBeHex(options.chain, 32)],
      ...listedStocks.map(({ address }) => is(options.missingSupply, address) ? [false, "0x"] : is(options.noCode, address) ? [true, "0x"]
        : [true, toBeHex(is(options.zeroSupply, address) ? 0n : 20000000000n, 32)])]]));
  };
  return { pairs, fetcher, requests, batches, options };
}

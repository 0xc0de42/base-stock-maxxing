import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Interface, toBeHex, toQuantity } from "ethers";
import { backendSettings } from "./backend-settings.mts";

export const markets: { usdc: string; pools: {symbol: string; pool: string; address: string}[] } =
  JSON.parse(readFileSync(new URL("../../backend/src/catalog/cstockPools.json", import.meta.url), "utf8"));
const abi = new Interface(["function aggregate3((address,bool,bytes)[]) returns ((bool,bytes)[])"]);
const hash = "0x" + "8".repeat(64);

export function stockFixture(now = Date.now) {
  const pairs = markets.pools.map((m, i) => ({
    chainId: "base", dexId: "aero", pairAddress: m.pool.toLowerCase(),
    baseToken: { address: m.address.toLowerCase() }, quoteToken: { address: markets.usdc.toLowerCase() },
    priceUsd: "123.45", priceChange: { h24: i === 1 ? 0 : -2.5 }, volume: { h24: i === 1 ? 0 : 10000 },
    marketCap: 9999, fdv: 8888,
  }));
  const requests: string[] = [];
  const options = { chain: 31337, missingSupply: -1, zeroSupply: -1, ageSeconds: 0 };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "api.dexscreener.com") {
      requests.push("pairs");
      assert.equal(url.href, "https://api.dexscreener.com/latest/dex/pairs/base/" + markets.pools.map(p => p.pool).join(","));
      return Response.json({ pairs: [...pairs].reverse() });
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
      markets.pools.map(m => [m.address, "0x18160ddd"]));
    return result(abi.encodeFunctionResult("aggregate3", [[[true, toBeHex(options.chain, 32)],
      ...markets.pools.map((_, i) => i === options.missingSupply ? [false, "0x"] : [true, toBeHex(i === options.zeroSupply ? 0n : 20000000000n, 32)])]]));
  };
  return { pairs, fetcher, requests, options };
}

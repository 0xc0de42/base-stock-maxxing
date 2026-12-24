import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress, Interface, toBeHex, ZeroAddress, type TransactionRequest } from "ethers";
import { err, ok } from "@fusion/catalog-contracts";
import listed from "../../../backend/src/catalog/cstockListing.json" with { type: "json" };
import current from "../../../backend/src/catalog/cstockPools.json" with { type: "json" };
import { stockListingSchema, stockPoolsSchema } from "../../../backend/src/catalog/cstockPools.js";
import { MIN_POOL_USDC, proposeStockPools, type BaseReader } from "../../../scripts/maintenance/refresh-stock-pools.cts";
import { testDouble } from "../../helpers/test-double.cts";

const listing = stockListingSchema.parse(listed), existing = stockPoolsSchema.parse(current);
const known = new Set(existing.pools.map(entry => entry.address));
const [funded, small, idle, foreign, ...rest] = listing.stocks.filter(stock => !known.has(stock.address));
const multicall = new Interface(["function aggregate3((address,bool,bytes)[]) returns ((bool,bytes)[])"]);
const abi = new Interface([
  "function getPool(address, address, int24) view returns (address)", "function token0() view returns (address)",
  "function token1() view returns (address)", "function tickSpacing() view returns (int24)",
  "function liquidity() view returns (uint128)", "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);
const pool = (i: number) => getAddress(toBeHex(0xabc00 + i, 20));

function base() {
  const state = { chainId: 8453n, replaced: false, failing: false, asked: new Set<string>() };
  const pools = new Map<string, typeof funded>([funded, small, idle, foreign].map((stock, i) => [pool(i), stock] as const));
  const answer = (target: string, data: string): unknown => {
    const call = abi.parseTransaction({ data });
    assert.ok(call);
    if (call.name === "getPool") {
      assert.equal(target, existing.factory);
      assert.equal(call.args[0], existing.usdc);
      assert.equal(call.args[2], 10n);
      state.asked.add(call.args[1]);
      return [...pools].find(([, stock]) => stock.address === call.args[1])?.[0] ?? ZeroAddress;
    }
    if (call.name === "decimals") return 8n;
    if (call.name === "balanceOf") return call.args[0] === pool(1) ? MIN_POOL_USDC - 1n : MIN_POOL_USDC;
    const stock = pools.get(target);
    assert.ok(stock);
    if (call.name === "liquidity") return stock === idle ? 0n : 1n;
    if (call.name === "tickSpacing") return 10n;
    const tokens = [existing.usdc, stock.address].sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1);
    if (stock === foreign) tokens.reverse();
    return tokens[call.name === "token0" ? 0 : 1];
  };
  const reader = testDouble<BaseReader>({
    async getNetwork() { return { chainId: state.chainId }; },
    async getBlock(tag: string | number) { return { number: 9, hash: toBeHex(state.replaced && tag === 9 ? 10 : 9, 32) }; },
    async call(tx: TransactionRequest) {
      assert.equal(tx.blockTag, 9);
      if (state.failing) throw new Error("https://secret.example/key failed");
      const [calls] = multicall.decodeFunctionData("aggregate3", String(tx.data));
      return multicall.encodeFunctionResult("aggregate3", [calls.map(([target, , data]: [string, boolean, string]) => {
        const call = abi.parseTransaction({ data });
        assert.ok(call);
        return [true, abi.encodeFunctionResult(call.name, [answer(target, data)])];
      })]);
    },
  });
  return { state, reader };
}

test("the refresh appends only funded, in-range pools and never touches a reviewed one", async () => {
  const { state, reader } = base();
  assert.deepEqual(await proposeStockPools(reader, listing, existing),
    ok({ ...existing, pools: [...existing.pools, { ...funded, pool: pool(0) }] }));
  assert.deepEqual(state.asked, new Set([funded, small, idle, foreign, ...rest].map(stock => stock.address)));
});

test("the refresh proposes nothing on another chain, a replaced block or a failed read, and keeps the endpoint private", async () => {
  for (const [patch, code] of [[{ chainId: 1n }, "WRONG_CHAIN"], [{ replaced: true }, "BLOCK_REPLACED"],
    [{ failing: true }, "RPC_UNAVAILABLE"]] as const) {
    const { state, reader } = base();
    Object.assign(state, patch);
    assert.deepEqual(await proposeStockPools(reader, listing, existing), err({ code }));
  }
});

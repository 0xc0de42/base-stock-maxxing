import assert from "node:assert/strict";
import { test } from "node:test";
import { Interface, toBeHex, type AbstractProvider, type TransactionRequest } from "ethers";
import { assetDestinationQuery, none, ok, some } from "@fusion/catalog-contracts";
import { createAssetCollection } from "../../../backend/src/assets/collection.js";
import { createStockRoutes, STOCK_ROUTES_TTL_MS } from "../../../backend/src/assets/stockRoutes.js";
import { readCStocks } from "../../../backend/src/catalog/cstocks.js";
import { listedStocks } from "../../helpers/cstock-market.mjs";
import { recordedLog, silentLogger } from "../../helpers/log.mts";
import { testDouble } from "../../helpers/test-double.cts";

const executor = toBeHex(3, 20), hash = toBeHex(30, 32);
const multicall = new Interface(["function aggregate3((address,bool,bytes)[]) returns ((bool,bytes)[])"]);
const assetKind = new Interface(["function assetKind(address) view returns (uint8)"]);
const stocks = listedStocks.map(stock => stock.address.toLowerCase());

/** An executor that knows stocks[0] as a stock and stocks[1] as a Clanker token. */
function fork() {
  const state = { now: 1_000, calls: 0, answer: "ok" as "ok" | "short" | "offline" | "replaced" | "hangs" };
  const provider = testDouble<AbstractProvider>({
    async getBlock(tag: string | number) {
      return { number: 30, hash: state.answer === "replaced" && tag === 30 ? toBeHex(31, 32) : hash };
    },
    async call(tx: TransactionRequest) {
      state.calls++;
      assert.equal(tx.blockTag, 30);
      if (state.answer === "offline") throw new Error("RPC down");
      if (state.answer === "hangs") return new Promise<string>(() => {});
      const [calls] = multicall.decodeFunctionData("aggregate3", String(tx.data));
      const replies = calls.map(([target, allowFailure, data]: [string, boolean, string]) => {
        assert.equal(target, executor);
        assert.equal(allowFailure, false);
        const index = stocks.indexOf(String(assetKind.decodeFunctionData("assetKind", data)[0]).toLowerCase());
        assert(index >= 0);
        return [true, toBeHex(index === 0 ? 1 : index === 1 ? 2 : 0, 32)];
      });
      assert.equal(replies.length, 136);
      return multicall.encodeFunctionResult("aggregate3", [state.answer === "short" ? replies.slice(1) : replies]);
    },
  });
  const { logger, lines } = recordedLog();
  return { state, lines, routes: createStockRoutes(provider, executor, { logger, timeoutMs: 20, now: () => state.now }) };
}

test("the executor is asked once per window about every listed stock, and only kind 1 counts as a stock", async () => {
  const { state, routes } = fork();
  const [a, b] = await Promise.all([routes(), routes()]);
  assert.deepEqual(a, some(new Set([stocks[0]])));
  assert.equal(a, b);
  state.now += STOCK_ROUTES_TTL_MS - 1;
  await routes();
  assert.equal(state.calls, 1);
  state.now += 1;
  await routes();
  assert.equal(state.calls, 2);
});

test("an incomplete, replaced, failed or slow read is no answer, and is retried soon", async () => {
  for (const answer of ["short", "replaced", "offline", "hangs"] as const) {
    const { state, lines, routes } = fork();
    state.answer = answer;
    assert.deepEqual(await routes(), none(), answer);
    assert.deepEqual(lines.map(line => line.event), answer === "offline" ? ["catalog.stocks.failed"] : [], answer);
    state.answer = "ok";
    assert.deepEqual(await routes(), none());
    state.now += 5_000;
    assert.deepEqual(await routes(), some(new Set([stocks[0]])));
  }
});

test("lists and exact lookups mark a stock the executor refuses, and recover as soon as it is accepted", async () => {
  const listed = readCStocks();
  assert.equal(listed.kind, "ok");
  const execution = { kind: "source-chain" } as const, scope = { deploymentId: "routes", chainId: 8453 } as const;
  let accepted = new Set([stocks[0]]);
  const read = createAssetCollection([{ ...scope, execution, stockRoutes: async () => some(accepted),
    fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: 1 }) }],
    async () => ok({ rows: listed.value.rows, next: none(), fetchedAtMs: 1 }), { logger: silentLogger, now: () => 1 });
  const { sources } = assetDestinationQuery(scope, "stocks").filters;
  const status = async (addresses?: string[]) => {
    const result = await read({ scope, sources, addresses });
    assert.equal(result.kind, "ok");
    return new Map(result.value.rows.map(row => [row.identity.address.toLowerCase(), row.capabilities]));
  };
  const blocked = { status: "unavailable", deploymentId: "routes", reason: "route-unavailable" };
  const open = { status: "unverified", deploymentId: "routes" };
  const all = await status();
  assert.equal(all.size, 136);
  for (const stock of stocks) assert.deepEqual(all.get(stock), stock === stocks[0] ? open : blocked);
  assert.deepEqual([...await status([stocks[1], stocks[0]])], [[stocks[1], blocked], [stocks[0], open]]);
  accepted = new Set([stocks[0], stocks[1]]);
  assert.deepEqual((await status()).get(stocks[1]), open);
});

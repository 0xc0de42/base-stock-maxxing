"use strict";
import assert = require("node:assert/strict");
import test = require("node:test");
import { forkStocks } from "../../../scripts/contracts/fork-stocks.cts";
import { stockRegistry } from "../../../scripts/contracts/vault-base-markets.cts";
import { originalStocks } from "../../../scripts/demo/original-stocks";

const without = (...symbols: string[]) => {
  const missing = new Set(stockRegistry.pools.filter(row => symbols.includes(row.symbol)).map(row => row.pool));
  assert.equal(missing.size, symbols.length);
  return { getCode: async (pool: unknown) => missing.has(String(pool)) ? "0x" : "0x60" };
};

test("a fork deployment keeps the reviewed pools it has, in order, and names the ones it leaves out", async t => {
  const log = t.mock.method(console, "log", () => {});
  assert.deepEqual(await forkStocks(without()), stockRegistry.pools);
  assert.equal(log.mock.callCount(), 0);

  const newer = ["IQQc", "IVVc", "SOXXc"];
  assert.deepEqual(await forkStocks(without(...newer)), stockRegistry.pools.filter(row => !newer.includes(row.symbol)));
  assert.equal(log.mock.callCount(), 1);
  assert.match(String(log.mock.calls[0].arguments[0]), /3 stocks.*IQQc, IVVc, SOXXc/);
});

test("a fork without one of the original 14 pools is refused, as is a failed read", async () => {
  assert.equal(originalStocks.length, 14);
  for (const { symbol } of originalStocks)
    await assert.rejects(forkStocks(without(symbol)), { message: `Original stock pools have no code on this fork: ${symbol}` });
  await assert.rejects(forkStocks({ getCode: async () => { throw new Error("RPC down"); } }), /RPC down/);
});

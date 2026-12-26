import test from "node:test";
import assert from "node:assert/strict";
import { Interface, type JsonRpcProvider } from "ethers";
import { INDEX_ERC20_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { VAULT_EXECUTION_ABI } from "../../../packages/fusion-read/src/vaultRoutes";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units";
import { batchPortfolios } from "../../../scripts/demo/batch/portfolios";
import { asset } from "../../../scripts/demo/curated/collection";
import { recipes } from "../../../scripts/demo/curated/recipes";
import { originalStocks } from "../../../scripts/demo/original-stocks";
import { readStocks } from "../../../scripts/demo/seed/stocks";
import { indexedSlot } from "../../../scripts/demo/showcase";
import { testDouble } from "../../helpers/test-double.cts";

// All three hashes come from the catalog of 14 stocks. Journals on running forks depend on them, so a change here breaks those forks.
test("a longer stock catalog changes neither the 132 portfolios nor the stocks in a journal's identity", () => {
  assert.equal(hashValue(originalStocks), "0x8353e1a641c495316dc466564d8a945024a0af41edda7df29dcfc2308b6a00d8");
  const portfolios = batchPortfolios(96, recipes);
  assert.equal(portfolios.length, 132);
  assert.equal(hashValue(portfolios), "0x42b89adc33bdbd10ca74c5a108df046bc38c844ba524eb459943930e8772048b");
  const picks = Array.from({ length: 96 }, (_, index) => indexedSlot(index, 96).form.picks);
  assert.equal(hashValue(picks), "0x98b145c48137fa5a4065892a528e96f4aa2113230e15979fac602cc35ca9fd09");
});

test("a curated recipe can only name one of the original stocks", () => {
  assert.equal(asset({ kind: "stock", key: "NVDAc", bps: 10_000 }, new Map()),
    originalStocks.find(stock => stock.symbol === "NVDAc")?.address);
  assert.equal(asset({ kind: "stock", key: "IVVc", bps: 10_000 }, new Map()), undefined);
});

const multicall = new Interface(["function aggregate3((address,bool,bytes)[]) returns ((bool,bytes)[])"]);
const token = new Interface(INDEX_ERC20_ABI);
const executor = new Interface(VAULT_EXECUTION_ABI);
const target = asAddress("0x0000000000000000000000000000000000000042");

/** An executor deployed with only the original stocks, which rejects every other one. */
function deployed(kind = 1n) {
  return testDouble<JsonRpcProvider>({
    call: async ({ data }: { data: string }) => {
      const [calls] = multicall.decodeFunctionData("aggregate3", data);
      const results = Array.from(calls, call => {
        const [address, , input] = call as [string, boolean, string];
        if (address !== target) {
          const method = token.parseTransaction({ data: input })?.name;
          assert(method);
          return [true, token.encodeFunctionResult(method, [method === "decimals" ? 18 : method])];
        }
        const request = executor.parseTransaction({ data: input });
        assert(request);
        const stock = originalStocks.find(row => asAddress(row.address) === asAddress(request.args[0]));
        assert(stock, "Asked about a stock this deployment may not have");
        return [true, executor.encodeFunctionResult(request.name, [request.name === "assetKind" ? kind : stock.pool])];
      });
      return multicall.encodeFunctionResult("aggregate3", [results]);
    },
  });
}

test("a seed client reads only the original stocks and still refuses one the executor does not accept", async () => {
  const block = { number: 1, hash: "0x" + "1".repeat(64), timestamp: 1 };
  const read = await readStocks(deployed(), target, block, 8);
  assert.deepEqual([...read].map(([address, stock]) => [address, stock.pool]),
    originalStocks.map(stock => [asAddress(stock.address), asAddress(stock.pool)]));
  await assert.rejects(readStocks(deployed(0n), target, block, 8), assert.AssertionError);
});

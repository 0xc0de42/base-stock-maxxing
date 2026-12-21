import assert from "node:assert/strict";
import { Interface, type JsonRpcProvider } from "ethers";
import { z } from "zod";
import stocks from "../../../backend/src/catalog/cstockPools.json";
import { INDEX_ERC20_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { VAULT_EXECUTION_ABI } from "../../../packages/fusion-read/src/vaultRoutes";
import type { Address, BlockRef, TokenMeta } from "../../../frontend/src/fusion/live/types";
import { asAddress } from "../../../frontend/src/fusion/live/units";
import { waves } from "./batches";

const multi = "0xcA11bde05977b3631167028862bE2a173976CA11";
const abi = new Interface(["function aggregate3((address,bool,bytes)[]) returns ((bool,bytes)[])"]);
const token = new Interface(INDEX_ERC20_ABI);
const executor = new Interface(VAULT_EXECUTION_ABI);
export type Stock = { token: TokenMeta; pool: Address };

// Only the fixed stock catalog is cached for the lifetime of a seed client.
// The executor sets these pools at deployment. Never cache prices across heads.
export async function readStocks(rpc: JsonRpcProvider, target: Address, block: BlockRef, width: number) {
  const result = new Map<Address, Stock>();
  const pools = new Set<string>();
  for (const group of waves(stocks.pools, width, () => [])) {
    const calls = group.flatMap(({ address }) => [
      ...["name", "symbol", "decimals"].map(method => [address, false, token.encodeFunctionData(method)]),
      ...["assetKind", "stockPool"].map(method => [target, false, executor.encodeFunctionData(method, [address])]),
    ]);
    const data = abi.encodeFunctionData("aggregate3", [calls]);
    const response = await rpc.call({ to: multi, data, blockTag: block.number });
    const [output] = abi.decodeFunctionResult("aggregate3", response);
    assert.equal(output.length, calls.length);
    for (const [index, stock] of group.entries()) {
      const read = (offset: number, iface: Interface, method: string): unknown => {
        const [success, bytes] = output[index * 5 + offset];
        assert.equal(success, true);
        return iface.decodeFunctionResult(method, bytes)[0];
      };
      const address = asAddress(stock.address);
      const name = z.string().parse(read(0, token, "name")).slice(0, 200);
      const symbol = z.string().parse(read(1, token, "symbol")).slice(0, 80);
      const decimals = Number(z.bigint().min(0n).max(18n).parse(read(2, token, "decimals")));
      assert.equal(read(3, executor, "assetKind"), 1n);
      const pool = asAddress(z.string().parse(read(4, executor, "stockPool")));
      assert(pool === asAddress(stock.pool) && !pools.has(pool), "Unexpected or shared stock pool");
      pools.add(pool);
      result.set(address, { token: { address, name, symbol, decimals }, pool });
    }
  }
  return result;
}

import assert from "node:assert/strict";
import type { JsonRpcProvider } from "ethers";
import { originalStocks } from "../demo/original-stocks";
import { stockRegistry } from "./vault-base-markets.cts";

/** The reviewed pools that exist on this fork. AeroStockExecutor's constructor reverts on any pool newer than the pinned block. */
export async function forkStocks(provider: Pick<JsonRpcProvider, "getCode">) {
  const present: typeof stockRegistry.pools = [], absent: string[] = [];
  for (const stock of stockRegistry.pools) {
    if (await provider.getCode(stock.pool) === "0x") absent.push(stock.symbol);
    else present.push(stock);
  }
  const lost = originalStocks.filter(stock => !present.includes(stock)).map(stock => stock.symbol);
  assert(lost.length === 0, `Original stock pools have no code on this fork: ${lost.join(", ")}`);
  if (absent.length) console.log(`Left out ${absent.length} stocks whose pools have no code on this fork: ${absent.join(", ")}`);
  return present;
}

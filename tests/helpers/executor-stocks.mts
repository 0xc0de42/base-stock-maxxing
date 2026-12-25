import assert from "node:assert/strict";
import { Contract, type AbstractProvider } from "ethers";
import { VAULT_EXECUTION_ABI } from "../../packages/fusion-read/src/vaultRoutes.js";
import { stockRegistry } from "../../scripts/contracts/vault-base-markets.cts";

/** The reviewed stocks this deployment can trade. A fork older than a pool was deployed without it. */
export async function executorStocks(provider: AbstractProvider, executor: string) {
  const routes = new Contract(executor, VAULT_EXECUTION_ABI, provider);
  const stocks: typeof stockRegistry.pools = [];
  for (const stock of stockRegistry.pools) if (await routes.assetKind(stock.address) === 1n) stocks.push(stock);
  assert(stocks.length >= 14, `Expected at least 14 tradable stocks, found ${stocks.length}`);
  return stocks;
}

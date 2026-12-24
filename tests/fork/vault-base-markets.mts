/** Run on a private, disposable Base Anvil fork. Each case restores its own snapshot. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Contract, Interface, formatUnits, type LogDescription } from "ethers";
import { IndexClient } from "../../frontend/src/fusion/index/client.js";
import { VAULT_FIRST_PURCHASE } from "../../frontend/src/fusion/index/vaultFees.js";
import type { Address } from "../../frontend/src/fusion/live/types.js";
import { asAddress } from "../../frontend/src/fusion/live/units.js";
import { INDEX_FACTORY_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { connectFork } from "../../scripts/contracts/base-fork.cts";
import { ax1, legacyMarkets } from "../../scripts/contracts/vault-base-markets.cts";
import { executorStocks } from "../helpers/executor-stocks.mts";

assert.equal(process.env.DISPOSABLE_VAULT_FORK, "1", "This test reverts its snapshots. Use a private fork only.");
const file = process.env.VAULT_MANIFEST;
assert(file && process.env.RPC_URL);
const manifest = parseIndexDeployment(JSON.parse(await readFile(file, "utf8")));
assert.equal(manifest.executionVersion, 5);
const provider = await connectFork();
try {
  const client = new IndexClient(manifest, provider);
  const creator = await provider.getSigner(0), buyer = await provider.getSigner(1);
  const owner = asAddress(creator.address), holder = asAddress(buyer.address);
  const factory = new Interface(INDEX_FACTORY_ABI);
  const usdc = new Contract(manifest.settlementToken, ["function balanceOf(address) view returns(uint256)"], provider);
  const stocks = await executorStocks(provider, manifest.contracts.executor);
  // A vault holds at most ten assets, so every tradable stock is covered across several baskets.
  const baskets = Array.from({ length: Math.ceil(stocks.length / 10) }, (_, i) => stocks.slice(i * 10, i * 10 + 10));
  const tokens = [{ symbol: "AX1", address: ax1 },
    ...legacyMarkets(manifest.settlementToken).map(({ label, asset }) => ({ symbol: label, address: asset }))];
  const added = [
    { symbol: "MILF", address: "0x2d4bCC58fd1B101ae71c4B15C02178e1fBe777dF" },
    { symbol: "Conway", address: "0x86Cdd90bc48f7b5a866fEaAF5023B8802Dc2Ab07" },
    { symbol: "noice", address: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69" },
  ];
  const cases = [...baskets, tokens, [stocks[0], tokens[0]]];
  if (manifest.routePolicyVersion === 1) cases.unshift(added, ...added.map(token => [token]));

  async function isolated(test: () => Promise<void>) {
    const snapshot: unknown = await provider.send("evm_snapshot", []);
    assert.equal(typeof snapshot, "string");
    try {
      await test();
    } finally {
      assert.equal(await provider.send("evm_revert", [snapshot]), true);
    }
  }

  async function launchVault(assets: readonly { address: string }[], symbol: string) {
    const weight = Math.floor(100 / assets.length);
    const input = { name: "Market check", symbol, description: "", ...VAULT_FIRST_PURCHASE,
      picks: assets.map(({ address }, i) => ({ address, weight: String(i ? weight : 100 - weight * (assets.length - 1)) })) };
    await assert.rejects(client.prepareCreate(owner, { ...input, budgetUsdc: "850" }), /fixed first purchase/);
    await assert.rejects(client.prepareCreate(owner, { ...input, slippagePercent: "5" }), /fixed first purchase/);
    const quote = await client.prepareCreate(owner, input);
    assert.equal(quote.maxUsdc, 5_000_000n);
    const vault = quote.predictedVault;
    assert(vault && quote.fees);
    const start: bigint = await usdc.balanceOf(owner);
    const launch = await client.execute({ q: quote, signer: creator });
    const event: LogDescription | null | undefined = launch.logs.filter(log => log.address === manifest.contracts.factory)
      .map(log => factory.parseLog(log)).find(entry => entry?.name === "PortfolioCreated");
    assert(event && event.args.vault === vault && event.args.creator === owner);
    const spent = start - await usdc.balanceOf(owner);
    assert(spent > 0n && spent <= quote.maxUsdc);
    assert.equal(spent, event.args.spent);
    const market = await client.market(vault, owner);
    assert.equal(market.holdings.length, assets.length);
    for (const holding of market.holdings) assert(holding.amount > 0n && holding.valueUsdc && holding.valueUsdc > 0n);
    assert(market.userShares > 0n);
    return { vault, market, quote, launch };
  }

  async function trade(vault: Address) {
    const buy = await client.prepareDeposit(holder, vault, "2", "1");
    const start: bigint = await usdc.balanceOf(holder);
    const purchase = await client.execute({ q: buy, signer: buyer });
    const afterBuy: bigint = await usdc.balanceOf(holder);
    assert(start > afterBuy && start - afterBuy <= buy.maxUsdc);
    const bought = await client.market(vault, holder);
    assert.equal(bought.userShares, buy.shares);

    const sell = await client.prepareRedeem({ account: holder, address: vault, sharesText: formatUnits(buy.shares, 18), slippage: "1" });
    const sale = await client.execute({ q: sell, signer: buyer });
    const afterSale: bigint = await usdc.balanceOf(holder);
    const proceeds = afterSale - afterBuy;
    assert(proceeds > 0n && proceeds >= sell.estimatedUsdc * 99n / 100n);
    const sold = await client.market(vault, holder);
    assert.equal(sold.userShares, 0n);
    return { buy, purchase, bought, sell, sale, sold };
  }

  for (const assets of cases) {
    await isolated(async () => {
      const { vault, launch } = await launchVault(assets, "CHECK");
      const { purchase, sale } = await trade(vault);
      console.log(assets.map(asset => asset.symbol).join(", "), launch.hash, purchase.hash, sale.hash);
    });
  }

  if (manifest.routePolicyVersion === 1) {
    await isolated(async () => {
      const stock = await launchVault([stocks[0]], "STOCK");
      const token = await launchVault([added[0]], "TOKEN");
      const children = [stock.vault, token.vault];
      const parent = await launchVault(children.map(address => ({ address })), "PARENT");
      assert.deepEqual(new Set(parent.market.holdings.map(row => row.token.address)), new Set(children));
      assert(parent.market.holdings.every(row => row.route.kind === "index"));

      const { buy, purchase, bought, sell, sale, sold } = await trade(parent.vault);
      for (const quote of [parent.quote, buy, sell]) {
        assert(quote.fees && quote.nestedFees && quote.nestedFees.childTotal > 0n);
        assert.equal(quote.nestedFees.combinedTotal, quote.fees.total + quote.nestedFees.childTotal);
      }
      for (const [i, initial] of parent.market.holdings.entries()) {
        assert(buy.rows[i].amount > 0n && sell.rows[i].amount > 0n);
        assert.equal(bought.holdings[i].amount, initial.amount + buy.rows[i].amount);
        assert.equal(sold.holdings[i].amount, bought.holdings[i].amount - sell.rows[i].amount);
      }
      console.log("Nested", stock.launch.hash, token.launch.hash, parent.launch.hash, purchase.hash, sale.hash);
    });
  }
} finally {
  provider.destroy();
}

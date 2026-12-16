import assert from "node:assert/strict";
import { Contract, Interface, type JsonRpcProvider, type TransactionReceipt } from "ethers";
import { INDEX_ERC20_ABI, INDEX_FACTORY_ABI, STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi";
import { normalizePicks, type IndexClient } from "../../frontend/src/fusion/index/client";
import type { IndexMarket, IndexQuote } from "../../frontend/src/fusion/index/types";
import type { DemoPortfolio } from "../../frontend/src/fusion/live/demoPopulation";
import type { Address } from "../../frontend/src/fusion/live/types";
import { asAddress } from "../../frontend/src/fusion/live/units";
import { record } from "./records.cts";

const factoryAbi = new Interface(INDEX_FACTORY_ABI);
const vaultAbi = new Interface(STRATEGY_VAULT_ABI);

// A restored Anvil checkpoint keeps receipts but can lose historical eth_call
// state. Preserve exact review prices while the quote block is still available.
export async function launchReview(client: IndexClient, quote: IndexQuote) {
  const block = quote.binding.block;
  const legs = await Promise.all(quote.rows.map(async row => {
    const ratio = await client.ratio(row.token.address, row.route, block);
    assert(ratio, "Missing launch price");
    return { asset: row.token.address, amount: row.amount, ratio };
  }));
  return { block, legs, fees: quote.fees, nestedFees: quote.nestedFees };
}

function raw(value: unknown) {
  assert(typeof value === "string" && /^\d+$/.test(value));
  return BigInt(value);
}

export function verifyWeights(slot: DemoPortfolio, legs: unknown, amounts: readonly bigint[]) {
  const picks = normalizePicks(slot.form.picks.map(p => ({ address: p.asset, weight: p.weight })));
  assert(Array.isArray(legs) && legs.length === picks.length && amounts.length === picks.length);
  const values = picks.map(({ address }, i) => {
    const leg: unknown = legs[i];
    record(leg);
    record(leg.ratio);
    assert.equal(leg.asset, address);
    assert.equal(raw(leg.amount), amounts[i], "Creation receipt changed quantity");
    const ratio = { numerator: raw(leg.ratio.numerator), denominator: raw(leg.ratio.denominator) };
    assert(ratio.numerator > 0n && ratio.denominator > 0n);
    return { numerator: amounts[i] * ratio.denominator, denominator: ratio.numerator };
  });
  // Value receipt quantities at the reviewed price, preserving sub-USDC precision
  // until comparing the selected percentages to within one basis point.
  const scale = values.reduce((n, v) => n * v.denominator, 1n);
  const scaled = values.map(v => v.numerator * (scale / v.denominator));
  const total = scaled.reduce((a, b) => a + b, 0n);
  assert(total > 0n);
  for (const [i, amount] of scaled.entries()) {
    const drift = amount * 10_000n - total * picks[i].weight;
    assert(amount > 0n && drift >= -total && drift <= total, slot.form.name + ": initial weights differ from review");
  }
  return picks.map(p => p.address);
}

function deposit(receipt: TransactionReceipt, vault: string, holder: string) {
  assert.equal(receipt.status, 1);
  const event = receipt.logs.filter(log => log.address === vault)
    .map(log => vaultAbi.parseLog(log)).find(log => log?.name === "Deposited" && log.args.holder === holder);
  assert(event && event.args.shares > 0n, "Missing deposit receipt");
  return event.args;
}

export async function verifyLaunch(provider: JsonRpcProvider, factory: string, slot: DemoPortfolio,
  saved: unknown, creator: string, trader: string): Promise<Address> {
  record(saved);
  assert(saved.complete === true && saved.symbol === slot.form.symbol && typeof saved.vault === "string");
  assert(typeof saved.creation === "string" && typeof saved.deposit === "string");
  record(saved.review);
  record(saved.review.block);
  assert(typeof saved.review.block.number === "number");
  const [creation, purchase, block] = await Promise.all([
    provider.getTransactionReceipt(saved.creation), provider.getTransactionReceipt(saved.deposit),
    provider.getBlock(saved.review.block.number),
  ]);
  assert(creation && purchase && block && block.hash === saved.review.block.hash && block.number < creation.blockNumber);
  const event = creation.logs.filter(log => log.address === factory)
    .map(log => factoryAbi.parseLog(log)).find(log => log?.name === "PortfolioCreated");
  assert(event && event.args.creator === creator && event.args.vault === saved.vault && event.args.token === saved.vault,
    "Missing matching factory creation");
  const address = asAddress(event.args.token);
  const launch = deposit(creation, address, creator);
  const buy = deposit(purchase, address, trader);
  assert.equal(launch.shares, event.args.shares);
  assert.equal(launch.spentQuote, event.args.spent);
  assert.equal(launch.spentQuote, raw(saved.creatorSpent));
  assert.equal(buy.spentQuote, raw(saved.traderSpent));
  assert.equal(buy.shares, raw(saved.traderShares));
  const assets = verifyWeights(slot, saved.review.legs, launch.amounts);
  const vault = new Contract(address, STRATEGY_VAULT_ABI, provider);
  const [name, symbol, owner, funded, closed, constituents] = await Promise.all([
    vault.name(), vault.symbol(), vault.factory(), vault.funded(), vault.closed(), vault.constituents(),
  ]);
  assert.equal(name, slot.form.name);
  assert.equal(symbol, slot.form.symbol);
  assert(owner === factory && funded && !closed);
  assert.deepEqual(Array.from(constituents), assets);
  if (slot.form.symbol === "D0003") {
    for (const [i, asset] of assets.entries()) {
      const child = new Contract(asset, INDEX_ERC20_ABI, provider);
      assert.equal(deposit(creation, asset, address).shares, launch.amounts[i]);
      assert.equal(deposit(purchase, asset, address).shares, buy.amounts[i]);
      const balance = await vault.collateralBalance(asset);
      assert(balance > 0n && await child.balanceOf(address) >= balance, "Missing child shares");
    }
  }
  return address;
}

// Pro-rate each child's actual post-trade backing. Only cashBalance belongs to
// shareholders. Keep rounding below one micro-USDC per reported component.
export async function exposure(client: IndexClient, market: IndexMarket) {
  assert(market.cashUsdc !== undefined);
  const values = new Map<string, bigint>([["USDC", market.cashUsdc]]);
  function add(symbol: string, amount: bigint) {
    values.set(symbol, (values.get(symbol) ?? 0n) + amount);
  }
  for (const holding of market.holdings) {
    if (holding.route.kind !== "index") {
      assert(holding.valueUsdc !== undefined);
      add(holding.token.symbol, holding.valueUsdc);
      continue;
    }
    const child = await client.market(holding.token.address, undefined, market.block, false);
    assert(child.cashUsdc !== undefined && child.supply > 0n);
    add("USDC", child.cashUsdc * holding.amount / child.supply);
    for (const asset of child.holdings) {
      assert(asset.valueUsdc !== undefined);
      add(asset.token.symbol, asset.valueUsdc * holding.amount / child.supply);
    }
  }
  const total = [...values.values()].reduce((sum, value) => sum + value, 0n);
  assert(total > 0n);
  return { block: market.block, total, positions: [...values].map(([symbol, value]) =>
    ({ symbol, value, ppm: value * 1_000_000n / total })) };
}

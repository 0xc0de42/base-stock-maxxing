import assert from "node:assert/strict";
import { AbiCoder, keccak256, toBeHex, toQuantity } from "ethers";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { erc20, policy, type Context } from "../../scripts/contracts/v6-operator-config.mts";
import type { Steps } from "../../scripts/contracts/v6-operator-journal.mts";
import { checkTrade, ledger, type Scenario } from "./v6-operator-ledger.mts";

const coder = AbiCoder.defaultAbiCoder();
const word = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const unit = 10n ** 12n;
const share = 10n ** 18n;

// Probe only the USDC approval slot in a discarded eth_call. The quote always
// consumes the buyer's real balance and uses the live stock and Clanker pools.
async function quoteBuy(ctx: Context, data: string, cap: bigint): Promise<Result<bigint, string>> {
  const { settings: { buyer, launches: { parent }, tokens: { usdc } }, provider, blockTag } = ctx;
  const block = toQuantity(blockTag);
  const slots = Array.from({ length: 64 }, (_, i) => {
    const base = keccak256(coder.encode(["address", "uint256"], [buyer, i]));
    return keccak256(coder.encode(["address", "bytes32"], [parent, base]));
  });
  const marker = 0x5eedf000n;
  const probe = Object.fromEntries(slots.map((slot, i) => [slot, toBeHex(marker + BigInt(i), 32)]));
  const allowance = erc20(provider, usdc).interface.encodeFunctionData("allowance", [buyer, parent]);
  try {
    const value = word.parse(await provider.send("eth_call", [
      { to: usdc, data: allowance }, block, { [usdc]: { stateDiff: probe } },
    ]));
    const slot = slots[Number(BigInt(value) - marker)];
    if (!slot) return err("APPROVAL_SIMULATION_UNAVAILABLE");
    const result = word.parse(await provider.send("eth_call", [
      { from: buyer, to: parent, data }, block, { [usdc]: { stateDiff: { [slot]: toBeHex(cap, 32) } } },
    ]));
    return ok(BigInt(result));
  } catch {
    return err("BUY_SIMULATION_FAILED");
  }
}

export async function* trade(ctx: Context, s: Scenario, name: string, buy: boolean, shares: bigint,
  from = ctx.settings.buyer): Steps {
  ctx.stage = name + "-quote";
  const { parent: p, leaf } = s;
  const { provider, settings: { tokens, buyer } } = ctx;
  const usdc = erc20(provider, tokens.usdc);
  const at = { blockTag: ctx.blockTag };
  const amounts: bigint[] = [...await (buy ? p.vault.previewDeposit(shares, at) : p.vault.previewRedeem(shares, at))];
  if (amounts.some(v => v <= 0n)) return err("ZERO_TRADE_LEG");
  const deadline = ctx.time + 300;
  const encode = (bound: bigint) => p.vault.interface.encodeFunctionData(buy ? "depositQuote" : "redeemQuote",
    [shares, bound, deadline]);
  let quote: bigint;
  let bound: bigint;
  if (buy) {
    if (from !== buyer) return err("BUYER_REQUIRED");
    const balance = await usdc.balanceOf(buyer, at);
    const limit = balance < policy.maxBuy ? balance : policy.maxBuy;
    if (!limit) return err("INSUFFICIENT_USDC");
    const simulation = await quoteBuy(ctx, encode(limit), limit);
    if (simulation.kind === "error") return simulation;
    quote = simulation.value;
    bound = (quote * (10_000n + policy.tradeBps) + 9999n) / 10_000n;
    if (!quote || bound > limit) return err("BUY_OVER_BUDGET");
    const exact = await quoteBuy(ctx, encode(bound), bound);
    if (exact.kind === "error" || exact.value !== quote) return err("BUY_QUOTE_CHANGED");
    const before = await usdc.allowance(buyer, p.target, at);
    if (before !== 0n) return err("OUTSTANDING_BUYER_ALLOWANCE");
    const approval = yield {
      name: name + "-approval", from, to: tokens.usdc, data: usdc.interface.encodeFunctionData("approve", [p.target, bound]),
      expectedReturn: toBeHex(1n, 32),
      review: { spender: p.target, shares, amounts, simulatedSpend: quote, maxQuote: bound, deadline },
    };
    assert.equal(await usdc.allowance(buyer, p.target, { blockTag: approval.blockNumber }), bound);
    assert.equal(await usdc.balanceOf(buyer, { blockTag: approval.blockNumber }), balance);
  } else {
    if (await p.vault.balanceOf(from, at) < shares) return err("INSUFFICIENT_SHARES");
    try {
      quote = BigInt(word.parse(await provider.call({ from, to: p.target, data: encode(1n), ...at })));
    } catch {
      return err("SELL_SIMULATION_FAILED");
    }
    bound = quote * (10_000n - policy.tradeBps) / 10_000n;
    if (!bound) return err("ZERO_SALE_MINIMUM");
  }
  const receipt = yield {
    name, from, to: p.target, data: encode(bound), expectedReturn: toBeHex(quote, 32),
    review: { buy, shares, amounts, quote, bound, deadline, slippageBps: policy.tradeBps },
  };
  const checked = await checkTrade(ctx, name, p, leaf, receipt, buy, bound);
  assert.equal(checked.shares, shares);
  assert.deepEqual(checked.amounts, amounts);
  if (buy) assert.equal(await usdc.allowance(from, p.target, { blockTag: receipt.blockNumber }), 0n);
  return ok(true);
}

// A round trip releases the batch inventory while preserving the browser
// buyer's existing shares. Use actual idle credit, never estimated fees, to stop.
export async function* earn(ctx: Context, s: Scenario): Steps {
  if (!s.partial) {
    const buy = yield* trade(ctx, s, "buyer-buy", true, 2n * share);
    if (buy.kind === "error") return buy;
    const sale = yield* trade(ctx, s, "buyer-partial", false, share);
    if (sale.kind === "error") return sale;
  }
  const { thresholds } = ctx.settings.routes;
  for (let batch = 0; batch <= policy.maxBatches; batch++) {
    const { idle, supply, basket } = await ledger(ctx, s.parent);
    if (idle.every((value, i) => value >= thresholds[i])) {
      ctx.checks.earned = { thresholds, idle, batches: batch };
      return ok(true);
    }
    if (batch === policy.maxBatches) return err("BATCH_LIMIT");
    // One share initially represents one USDC of principal. Reduce quantity as
    // retained cash increases. Only the exact mixed simulation can permit a buy.
    const shares = 100n * share * supply / (supply + basket * unit);
    const buy = yield* trade(ctx, s, "batch-" + batch + "-buy", true, shares);
    if (buy.kind === "error") return buy;
    const sale = yield* trade(ctx, s, "batch-" + batch + "-sale", false, shares);
    if (sale.kind === "error") return sale;
  }
  return err("BATCH_LIMIT");
}

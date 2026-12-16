import assert from "node:assert/strict";
import { Contract, isCallException } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { contract } from "../../scripts/contracts/strategy-manifest.mts";
import { erc20, policy, type Context } from "../../scripts/contracts/v6-operator-config.mts";
import type { Steps } from "../../scripts/contracts/v6-operator-journal.mts";
import { event, ledger, type Scenario } from "./v6-operator-ledger.mts";
import { earn, trade } from "./v6-operator-trades.mts";

const min = (a: bigint, b: bigint) => a < b ? a : b;
const uint = z.bigint().nonnegative();
const position = z.tuple([uint, uint, uint, uint]);
const savingsAbi = [
  "function balanceOf(address) view returns(uint256)", "function previewDeposit(uint256) view returns(uint256)",
  "function previewRedeem(uint256) view returns(uint256)",
];
// Avantis is the only strategy route. Route slots 1 and 2 are reserved and never paused.
const AVANTIS = 0;

async function bindings(ctx: Context, { parent: p }: Scenario) {
  const { provider, settings: { tokens } } = ctx;
  const at = { blockTag: ctx.blockTag };
  const strategy = contract("AvantisStrategy", p.avantis, provider);
  assert.equal(await strategy.allocator(at), p.allocator.target);
  assert.equal(await strategy.settlement(at), tokens.usdc);
  assert.equal(await strategy.savings(at), tokens.avUSDC);
}

export async function state(ctx: Context, s: Scenario, blockTag = ctx.blockTag) {
  const { provider, settings: { tokens, buyer, launches: { creator } } } = ctx;
  const { parent: p, leaf, control, reference } = s;
  const at = { blockTag };
  const strategy = contract("AvantisStrategy", p.avantis, provider);
  const usdc = erc20(provider, tokens.usdc);
  const [parent, child, other, shares, balance, allowances, creatorShares, buyerShares, paused] =
    await Promise.all([
      ledger(ctx, p, blockTag), ledger(ctx, leaf, blockTag), ledger(ctx, control, blockTag),
      erc20(provider, tokens.avUSDC).balanceOf(p.avantis, at), usdc.balanceOf(p.avantis, at),
      Promise.all([usdc.allowance(p.allocator.target, p.avantis, at), usdc.allowance(p.avantis, tokens.avUSDC, at)]),
      p.vault.balanceOf(creator, at), p.vault.balanceOf(buyer, at),
      Promise.all([0, 1, 2].map(async i => z.boolean().parse(await p.allocator.paused(i, at)))),
    ]);
  const [accounted, basis, realizedCost, realizedProceeds] = position.parse(await Promise.all([
    strategy.accountedShares(at), strategy.costBasis(at), strategy.realizedCost(at), strategy.realizedProceeds(at),
  ]));
  assert.deepEqual(other, reference);
  assert.equal(await control.vault.balanceOf(creator, at), reference.supply);
  assert.equal(creatorShares + buyerShares, parent.supply);
  assert.equal(balance, 0n);
  assert.deepEqual(allowances, [0n, 0n]);
  assert.deepEqual(paused.slice(1), [false, false]);
  assert.equal(shares, accounted);
  return { parent, child, control: other, creatorShares, buyerShares, paused, shares, accounted, basis,
    realizedCost, realizedProceeds, realizedPnL: realizedProceeds - realizedCost,
    allowances: { allocatorToAvantis: allowances[0], strategyToSavings: allowances[1] } };
}

async function* avantis(ctx: Context, s: Scenario,
  name: "invest" | "partial-unwind" | "final-unwind" | "closeout-invest" | "post-close-unwind"): Steps {
  ctx.stage = name;
  const { provider, settings: { routes, tokens } } = ctx;
  const { parent: p } = s;
  const before = await state(ctx, s);
  const invest = name === "invest" || name === "closeout-invest";
  const amount = invest ? min(before.parent.idle[AVANTIS], routes.maxAmounts[AVANTIS])
    : name === "partial-unwind" ? before.shares / 2n : before.shares;
  if (!amount || (invest && amount < routes.thresholds[AVANTIS])) return err("AVANTIS_BELOW_THRESHOLD");
  const savings = new Contract(tokens.avUSDC, savingsAbi, provider);
  const at = { blockTag: ctx.blockTag };
  const preview = uint.parse(invest ? await savings.previewDeposit(amount, at) : await savings.previewRedeem(amount, at));
  const minimum = preview * (10_000n - policy.avantisBps) / 10_000n;
  if (!minimum) return err("AVANTIS_NO_QUOTE");
  const deadline = ctx.time + 300;
  const receipt = yield {
    name, from: routes.operator, to: await p.allocator.getAddress(),
    data: p.allocator.interface.encodeFunctionData(invest ? "invest" : "unwind", [amount, minimum, deadline]),
    review: { strategy: p.avantis, amount, preview, minimum, deadline },
  };
  const after = await state(ctx, s);
  const strategy = contract("AvantisStrategy", p.avantis, provider);
  const cash = after.parent.credit - before.parent.credit;
  const shares = after.shares - before.shares;
  const cost = invest ? 0n : before.basis * amount / before.shares;
  if (invest) {
    assert.equal(cash, -amount);
    assert(shares >= minimum);
    assert.deepEqual(event(receipt, strategy, "Invested"), [amount, shares]);
  } else {
    assert.equal(shares, -amount);
    assert(cash >= minimum);
    assert.deepEqual(event(receipt, strategy, "Unwound"), [amount, cash, cost]);
  }
  const proceeds = invest ? 0n : cash;
  assert.deepEqual(after, {
    ...before, shares: before.shares + shares, accounted: before.accounted + shares,
    basis: before.basis + (invest ? amount : -cost), realizedCost: before.realizedCost + cost,
    realizedProceeds: before.realizedProceeds + proceeds, realizedPnL: before.realizedPnL + proceeds - cost,
    parent: { ...before.parent, credit: before.parent.credit + cash,
      idle: before.parent.idle.map((v, i) => i === AVANTIS ? v + cash : v) },
  });
  if (!invest && name !== "partial-unwind") assert.equal(after.basis + after.shares, 0n);
  ctx.checks[name] = { before, after, cash, shares, cost, proceeds, signedPnL: proceeds - cost };
  return ok(true);
}

async function* pause(ctx: Context, s: Scenario, paused: boolean): Steps {
  const { parent: p } = s;
  const name = (paused ? "pause" : "resume") + "-Avantis";
  ctx.stage = name;
  const before = await state(ctx, s);
  const receipt = yield {
    name, from: ctx.settings.fixture.guardian, to: await p.allocator.getAddress(),
    data: p.allocator.interface.encodeFunctionData("setPaused", [AVANTIS, paused]), review: { route: AVANTIS, paused },
  };
  assert.deepEqual(event(receipt, p.allocator, "RoutePaused"), [BigInt(AVANTIS), paused]);
  const after = await state(ctx, s);
  assert.deepEqual(after, { ...before, paused: [paused, false, false] });
  ctx.checks[name] = { before, after };
  return ok(true);
}

// A paused or closed route rejects new investment without a transaction.
async function rejectedInvest(ctx: Context, s: Scenario): Promise<Result<true, string>> {
  const { parent: p } = s;
  const { routes } = ctx.settings;
  const amount = routes.thresholds[AVANTIS];
  const data = p.allocator.interface.encodeFunctionData("invest", [amount, 1n, ctx.time + 300]);
  try {
    await ctx.provider.call({ from: routes.operator, to: p.allocator.target, data, blockTag: ctx.blockTag });
    return err("INVEST_UNEXPECTEDLY_ALLOWED");
  } catch (cause) {
    if (!isCallException(cause) || cause.data !== p.allocator.interface.encodeErrorResult("InactiveRoute", []))
      return err("WRONG_INVEST_REJECTION");
  }
  ctx.checks[ctx.stage] = { route: AVANTIS, amount, simulatedRevert: "InactiveRoute", block: ctx.blockTag };
  return ok(true);
}

export async function* execute(ctx: Context, s: Scenario): Steps {
  ctx.stage = "venue-bindings";
  await bindings(ctx, s);
  const initial = await state(ctx, s);
  assert.deepEqual(initial.paused, [false, false, false]);
  assert.equal(initial.shares + initial.basis + initial.realizedCost + initial.realizedProceeds, 0n);
  const earned = yield* earn(ctx, s);
  if (earned.kind === "error") return earned;
  for (const name of ["invest", "partial-unwind", "final-unwind"] as const) {
    const result = yield* avantis(ctx, s, name);
    if (result.kind === "error") return result;
  }
  const paused = yield* pause(ctx, s, true);
  if (paused.kind === "error") return paused;
  ctx.stage = "paused-Avantis-rejection";
  const blocked = await rejectedInvest(ctx, s);
  if (blocked.kind === "error") return blocked;
  // Buys and sells stay available while the strategy route is paused.
  for (const buy of [true, false]) {
    const result = yield* trade(ctx, s, buy ? "paused-buy" : "paused-sale", buy, 10n ** 18n);
    if (result.kind === "error") return result;
  }
  const resumed = yield* pause(ctx, s, false);
  if (resumed.kind === "error") return resumed;
  const funded = await state(ctx, s);
  assert(funded.parent.supply > 0n && funded.parent.idle[AVANTIS] > 0n);
  assert.equal(funded.shares + funded.basis, 0n);
  ctx.checks.funded = funded;
  return ok(true);
}

export async function* closeout(ctx: Context, s: Scenario): Steps {
  const before = await state(ctx, s);
  const invested = yield* avantis(ctx, s, "closeout-invest");
  if (invested.kind === "error") return invested;
  if (before.buyerShares > 0n) {
    const exit = yield* trade(ctx, s, "buyer-exit", false, before.buyerShares);
    if (exit.kind === "error") return exit;
  }
  const final = yield* trade(ctx, s, "final-exit", false, before.creatorShares, ctx.settings.launches.creator);
  if (final.kind === "error") return final;
  ctx.stage = "closed-Avantis-rejection";
  const rejected = await rejectedInvest(ctx, s);
  if (rejected.kind === "error") return rejected;
  const unwind = yield* avantis(ctx, s, "post-close-unwind");
  if (unwind.kind === "error") return unwind;
  const closed = await state(ctx, s);
  assert(closed.parent.closed && closed.parent.cash + closed.parent.basket + closed.parent.supply === 0n);
  assert(closed.parent.collateral.every(value => value === 0n) && closed.parent.balances.every(value => value === 0n));
  assert.equal(closed.shares + closed.basis, 0n);
  ctx.checks.closed = closed;
  return ok(true);
}

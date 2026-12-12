import assert from "node:assert/strict";
import { AbiCoder, Contract, isCallException, keccak256 } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { burnEvidence } from "../../scripts/contracts/strategy-burn.mts";
import { contract, type Manifest } from "../../scripts/contracts/strategy-manifest.mts";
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

async function bindings(ctx: Context, { parent: p }: Scenario) {
  const { provider, settings: { tokens, routes } } = ctx;
  const at = { blockTag: ctx.blockTag };
  const strategy = contract("AvantisStrategy", p.avantis, provider);
  const bridge = contract("CctpUsdcDispatcher", p.dispatcher, provider);
  for (const target of [strategy, bridge]) {
    assert.equal(await target.allocator(at), p.allocator.target);
    assert.equal(await target.settlement(at), tokens.usdc);
  }
  assert.equal(await strategy.savings(at), tokens.avUSDC);
  assert.equal(await bridge.vault(at), p.target);
  assert.equal(await bridge.llpReceiver(at), routes.llpReceiver);
  assert.equal(await bridge.hlpReceiver(at), routes.hlpReceiver);
  assert.equal(await bridge.messenger(at), tokens.messenger);
}

export async function state(ctx: Context, s: Scenario, blockTag = ctx.blockTag) {
  const { provider, settings: { tokens, buyer, launches: { creator } } } = ctx;
  const { parent: p, leaf, control, reference } = s;
  const at = { blockTag };
  const strategy = contract("AvantisStrategy", p.avantis, provider);
  const bridge = contract("CctpUsdcDispatcher", p.dispatcher, provider);
  const usdc = erc20(provider, tokens.usdc);
  const [parent, child, other, shares, balances, allowances, creatorShares, buyerShares, paused, sequence] =
    await Promise.all([
      ledger(ctx, p, blockTag), ledger(ctx, leaf, blockTag), ledger(ctx, control, blockTag),
      erc20(provider, tokens.avUSDC).balanceOf(p.avantis, at),
      Promise.all([usdc.balanceOf(p.avantis, at), usdc.balanceOf(p.dispatcher, at)]),
      Promise.all([
        usdc.allowance(p.allocator.target, p.avantis, at), usdc.allowance(p.allocator.target, p.dispatcher, at),
        usdc.allowance(p.avantis, tokens.avUSDC, at), usdc.allowance(p.dispatcher, tokens.messenger, at),
      ]),
      p.vault.balanceOf(creator, at), p.vault.balanceOf(buyer, at),
      Promise.all([0, 1, 2].map(async i => z.boolean().parse(await p.allocator.paused(i, at)))),
      Promise.all([1, 2].map(async i => uint.parse(await bridge.sequence(i, at)))),
    ]);
  const [accounted, basis, realizedCost, realizedProceeds] = position.parse(await Promise.all([
    strategy.accountedShares(at), strategy.costBasis(at), strategy.realizedCost(at), strategy.realizedProceeds(at),
  ]));
  assert.deepEqual(other, reference);
  assert.equal(await control.vault.balanceOf(creator, at), reference.supply);
  assert.equal(creatorShares + buyerShares, parent.supply);
  assert.deepEqual(balances, [0n, 0n]);
  assert.deepEqual(allowances, [0n, 0n, 0n, 0n]);
  assert.equal(shares, accounted);
  return { parent, child, control: other, creatorShares, buyerShares, paused, sequence, shares, accounted, basis,
    realizedCost, realizedProceeds, realizedPnL: realizedProceeds - realizedCost,
    allowances: { allocatorToAvantis: allowances[0], allocatorToBridge: allowances[1],
      strategyToSavings: allowances[2], bridgeToMessenger: allowances[3] } };
}

async function* avantis(ctx: Context, s: Scenario,
  name: "invest" | "partial-unwind" | "final-unwind" | "closeout-invest" | "post-close-unwind"): Steps {
  ctx.stage = name;
  const { provider, settings: { routes, tokens } } = ctx;
  const { parent: p } = s;
  const before = await state(ctx, s);
  const invest = name === "invest" || name === "closeout-invest";
  const amount = invest ? min(before.parent.idle[0], routes.maxAmounts[0])
    : name === "partial-unwind" ? before.shares / 2n : before.shares;
  if (!amount || (invest && amount < routes.thresholds[0])) return err("AVANTIS_BELOW_THRESHOLD");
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
      idle: before.parent.idle.map((v, i) => i === 0 ? v + cash : v) },
  });
  if (!invest && name !== "partial-unwind") assert.equal(after.basis + after.shares, 0n);
  ctx.checks[name] = { before, after, cash, shares, cost, proceeds, signedPnL: proceeds - cost };
  return ok(true);
}

export function operationId(parent: string, route: 1 | 2, sequence: bigint): string {
  return keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "address", "uint8", "uint256"],
    [31337, parent, route, sequence]));
}

async function* dispatch(ctx: Context, s: Scenario, route: 1 | 2): Steps {
  const { provider, settings: { routes, tokens } } = ctx;
  const { parent: p } = s;
  const name = route === 1 ? "LLP" : "HLP";
  ctx.stage = name;
  const before = await state(ctx, s);
  const at = { blockTag: ctx.blockTag };
  const bridge = contract("CctpUsdcDispatcher", p.dispatcher, provider);
  const minter = new Contract(tokens.minter, ["function burnLimitsPerMessage(address) view returns(uint256)"], provider);
  const limit = uint.parse(await minter.burnLimitsPerMessage(tokens.usdc, at));
  const amount = min(min(before.parent.idle[route], routes.maxAmounts[route]), limit);
  if (amount < routes.thresholds[route]) return err("DISPATCH_BELOW_THRESHOLD");
  const op = operationId(p.target, route, before.sequence[route - 1]);
  assert.equal(await bridge.nextOperationId(route, at), op);
  const deadline = ctx.time + 300;
  const receipt = yield {
    name, from: routes.operator, to: await p.allocator.getAddress(), burn: { dispatcher: p.dispatcher, operationId: op },
    data: p.allocator.interface.encodeFunctionData("dispatch", [route, amount, policy.bridgeFee, amount, deadline, op]),
    review: { route, amount, limit, minimum: amount, maxFee: policy.bridgeFee, operationId: op, deadline,
      receiver: route === 1 ? routes.llpReceiver : routes.hlpReceiver, domain: policy.domains[route - 1], finality: 2000 },
  };
  const after = await state(ctx, s);
  assert.deepEqual(after, {
    ...before, sequence: before.sequence.map((v, i) => i === route - 1 ? v + 1n : v),
    parent: { ...before.parent, credit: before.parent.credit - amount,
      idle: before.parent.idle.map((v, i) => i === route ? v - amount : v),
      dispatched: before.parent.dispatched.map((v, i) => i === route - 1 ? v + amount : v) },
  });
  const next = operationId(p.target, route, after.sequence[route - 1]);
  assert.notEqual(next, op);
  assert.equal(await bridge.nextOperationId(route, { blockTag: ctx.blockTag }), next);
  const proof: Pick<Manifest, "tokens" | "domains" | "llpReceiver" | "hlpReceiver"> = {
    tokens, domains: [...policy.domains], llpReceiver: routes.llpReceiver, hlpReceiver: routes.hlpReceiver,
  };
  // The fixed runner types this read-only verifier against its entire deployment
  // manifest. Only the four validated fields above are consumed by burnEvidence.
  const burn = burnEvidence(receipt, proof as Manifest, p.dispatcher, route, amount, op);
  ctx.checks[name] = { before, after, next, ...burn };
  return ok(true);
}

async function rejectedDispatch(ctx: Context, s: Scenario, route: 1 | 2): Promise<Result<true, string>> {
  const { parent: p } = s;
  const { routes } = ctx.settings;
  const amount = routes.thresholds[route];
  const before = await state(ctx, s);
  const op = operationId(p.target, route, before.sequence[route - 1]);
  const data = p.allocator.interface.encodeFunctionData("dispatch", [route, amount, 0n, amount, ctx.time + 300, op]);
  try {
    await ctx.provider.call({ from: routes.operator, to: p.allocator.target, data, blockTag: ctx.blockTag });
    return err("DISPATCH_UNEXPECTEDLY_ALLOWED");
  } catch (cause) {
    if (!isCallException(cause) || cause.data !== p.allocator.interface.encodeErrorResult("InactiveRoute", []))
      return err("WRONG_DISPATCH_REJECTION");
  }
  ctx.checks[ctx.stage] = { route, amount, operationId: op, simulatedRevert: "InactiveRoute", block: ctx.blockTag };
  return ok(true);
}

export async function* execute(ctx: Context, s: Scenario): Steps {
  ctx.stage = "venue-bindings";
  await bindings(ctx, s);
  const initial = await state(ctx, s);
  assert.deepEqual(initial.sequence, [0n, 0n]);
  assert.deepEqual(initial.paused, [false, false, false]);
  assert.equal(initial.shares + initial.basis + initial.realizedCost + initial.realizedProceeds, 0n);
  const earned = yield* earn(ctx, s);
  if (earned.kind === "error") return earned;
  for (const name of ["invest", "partial-unwind", "final-unwind"] as const) {
    const result = yield* avantis(ctx, s, name);
    if (result.kind === "error") return result;
  }
  for (const route of [1, 2] as const) {
    const result = yield* dispatch(ctx, s, route);
    if (result.kind === "error") return result;
  }
  const { parent: p } = s;
  const before = await state(ctx, s);
  const receipt = yield {
    name: "pause-LLP", from: ctx.settings.fixture.guardian, to: await p.allocator.getAddress(),
    data: p.allocator.interface.encodeFunctionData("setPaused", [1, true]), review: { route: 1, paused: true },
  };
  assert.deepEqual(event(receipt, p.allocator, "RoutePaused"), [1n, true]);
  assert.deepEqual(await state(ctx, s), { ...before, paused: [false, true, false] });
  ctx.stage = "paused-LLP-rejection";
  const blocked = await rejectedDispatch(ctx, s, 1);
  if (blocked.kind === "error") return blocked;
  for (const buy of [true, false]) {
    const result = yield* trade(ctx, s, buy ? "outstanding-buy" : "outstanding-sale", buy, 10n ** 18n);
    if (result.kind === "error") return result;
  }
  const funded = await state(ctx, s);
  assert(funded.parent.supply > 0n && funded.parent.dispatched.every(value => value > 0n));
  assert.deepEqual(funded.sequence, [1n, 1n]);
  assert.deepEqual(funded.parent.dispatched, before.parent.dispatched);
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
  ctx.stage = "closed-HLP-rejection";
  const rejected = await rejectedDispatch(ctx, s, 2);
  if (rejected.kind === "error") return rejected;
  const unwind = yield* avantis(ctx, s, "post-close-unwind");
  if (unwind.kind === "error") return unwind;
  const closed = await state(ctx, s);
  assert(closed.parent.closed && closed.parent.cash + closed.parent.basket + closed.parent.supply === 0n);
  assert(closed.parent.collateral.every(value => value === 0n) && closed.parent.balances.every(value => value === 0n));
  assert.deepEqual(closed.parent.dispatched, before.parent.dispatched);
  assert.deepEqual(closed.sequence, before.sequence);
  assert.equal(closed.shares + closed.basis, 0n);
  ctx.checks.closed = closed;
  return ok(true);
}

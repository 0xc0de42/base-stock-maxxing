import assert from "node:assert/strict";
import { Contract, type TransactionReceipt } from "ethers";
import { burnEvidence } from "./strategy-burn.mts";
import { contract, type Context } from "./strategy-manifest.mts";
import type { Step } from "./strategy-journal.mts";

export async function* venues(ctx: Context, vaultAddress: string): AsyncGenerator<Step, void, TransactionReceipt> {
  const { provider, manifest: m } = ctx;
  const at = () => ({ blockTag: ctx.blockTag });
  const vault = contract("FusionStrategyVault", vaultAddress, provider);
  const allocator: string = await vault.allocator(at());
  const ledger = contract("FusionFeeAllocator", allocator, provider);
  const avantis: string = await ledger.avantis(at());
  const dispatcher: string = await ledger.dispatcher(at());
  const strategy = contract("AvantisStrategy", avantis, provider);
  const bridge = contract("CctpUsdcDispatcher", dispatcher, provider);
  const operator = await provider.getSigner(m.operator);
  const guardian = await provider.getSigner(m.guardian);
  const erc20 = ["function balanceOf(address) view returns(uint256)", "function allowance(address,address) view returns(uint256)"];
  const usdc = new Contract(m.tokens.usdc, erc20, provider);
  const savings = new Contract(m.tokens.avUSDC, [
    ...erc20, "function previewDeposit(uint256) view returns(uint256)", "function previewRedeem(uint256) view returns(uint256)",
  ], provider);
  const minter = new Contract(m.tokens.minter, ["function burnLimitsPerMessage(address) view returns(uint256)"], provider);
  const limit: bigint = await minter.burnLimitsPerMessage(m.tokens.usdc, at());
  const routeConfigHash: string = await ledger.routeConfigHash(at());
  assert.equal(await bridge.llpReceiver(at()), m.llpReceiver);
  assert.equal(await bridge.hlpReceiver(at()), m.hlpReceiver);
  assert.equal(await bridge.messenger(at()), m.tokens.messenger);
  assert.equal(await strategy.savings(at()), m.tokens.avUSDC);

  async function snapshot(): Promise<Record<string, bigint>> {
    const state: Record<string, bigint> = {
      allocatorUSDC: await usdc.balanceOf(allocator, at()),
      avantisIdle: await ledger.idle(0, at()), llpIdle: await ledger.idle(1, at()), hlpIdle: await ledger.idle(2, at()),
      llpDispatched: await ledger.dispatched(1, at()), hlpDispatched: await ledger.dispatched(2, at()),
      shares: await savings.balanceOf(avantis, at()), accounted: await strategy.accountedShares(at()),
      basis: await strategy.costBasis(at()), realizedCost: await strategy.realizedCost(at()),
      realizedProceeds: await strategy.realizedProceeds(at()),
      strategyApproval: await usdc.allowance(allocator, avantis, at()),
      dispatchApproval: await usdc.allowance(allocator, dispatcher, at()),
      vaultApproval: await usdc.allowance(avantis, m.tokens.avUSDC, at()),
      messengerApproval: await usdc.allowance(dispatcher, m.tokens.messenger, at()),
    };
    assert.equal(state.allocatorUSDC, state.avantisIdle + state.llpIdle + state.hlpIdle);
    assert.equal(state.shares, state.accounted);
    assert.equal(state.strategyApproval + state.dispatchApproval + state.vaultApproval + state.messengerApproval, 0n);
    return state;
  }

  async function expiry() {
    const block = await provider.getBlock(ctx.blockTag);
    assert(block);
    return block.timestamp + 300;
  }

  let before = await snapshot();
  function record(name: string, after: Record<string, bigint>, extra: Record<string, unknown> = {}) {
    const delta: Record<string, bigint> = {};
    for (const key of Object.keys(after)) delta[key] = after[key] - before[key];
    ctx.evidence[name] = { before, after, delta, ...extra };
    before = after;
    return delta;
  }
  const base = { allocator, dispatcher, avantis, vaultAddress, routeConfigHash };
  for (const name of ["invest", "partial-unwind", "final-unwind"]) {
    const invest = name === "invest";
    const amount = invest ? before.avantisIdle : name === "partial-unwind" ? before.shares / 2n : before.shares;
    const preview: bigint = invest ? await savings.previewDeposit(amount, at()) : await savings.previewRedeem(amount, at());
    const minimum = preview * 999n / 1000n;
    assert(minimum > 0n);
    const deadline = await expiry();
    const data = ledger.interface.encodeFunctionData(invest ? "invest" : "unwind", [amount, minimum, deadline]);
    yield { name, data, signer: operator, to: allocator, review: { ...base, amount, preview, minimum, deadline } };
    const after = await snapshot();
    const delta = record(name, after);
    if (invest) {
      assert.equal(delta.allocatorUSDC, -amount);
      assert.equal(delta.basis, amount);
      assert(delta.shares >= minimum);
    } else {
      assert.equal(delta.shares, -amount);
      assert.equal(delta.realizedCost, -delta.basis);
      assert.equal(delta.realizedProceeds, delta.allocatorUSDC);
      assert(delta.allocatorUSDC >= minimum);
    }
  }
  assert.equal(before.basis + before.shares, 0n);
  for (const route of [1, 2] as const) {
    const name = route === 1 ? "LLP" : "HLP";
    const amount = route === 1 ? before.llpIdle : before.hlpIdle;
    assert(amount >= BigInt(m.thresholds[route]) && amount <= limit && amount <= BigInt(m.maxAmounts[route]));
    const operationId: string = await bridge.nextOperationId(route, at());
    const deadline = await expiry();
    const data = ledger.interface.encodeFunctionData("dispatch", [route, amount, 0, amount, deadline, operationId]);
    const receipt = yield { name, data, signer: operator, to: allocator, review: {
      ...base, route, amount, operationId, deadline, domain: m.domains[route - 1], maxFee: 0, minimum: amount,
      receiver: route === 1 ? m.llpReceiver : m.hlpReceiver, limit, finality: 2000,
    } };
    const delta = record(name, await snapshot(), burnEvidence(receipt, m, dispatcher, route, amount, operationId));
    assert.equal(delta.allocatorUSDC, -amount);
    assert.equal(route === 1 ? delta.llpDispatched : delta.hlpDispatched, amount);
    assert.equal(route === 1 ? before.llpIdle : before.hlpIdle, 0n);
    assert.notEqual(await bridge.nextOperationId(route, at()), operationId);
  }
  yield { name: "pause-LLP", signer: guardian, to: allocator, data: ledger.interface.encodeFunctionData("setPaused", [1, true]),
    review: { ...base, route: 1, paused: true } };
  assert.equal(await ledger.paused(1, at()), true);
  assert.equal(await ledger.paused(2, at()), false);
  record("pause-LLP", await snapshot());
}

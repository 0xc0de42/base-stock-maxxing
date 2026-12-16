import assert from "node:assert/strict";
import { Contract, type TransactionReceipt } from "ethers";
import { contract, type Context } from "./strategy-manifest.mts";
import type { Step } from "./strategy-journal.mts";

/** Avantis is the only strategy venue. Reserved legacy route slots 1 and 2 must stay empty. */
export async function* venues(ctx: Context, vaultAddress: string): AsyncGenerator<Step, void, TransactionReceipt> {
  const { provider, manifest: m } = ctx;
  const at = () => ({ blockTag: ctx.blockTag });
  const vault = contract("FusionStrategyVault", vaultAddress, provider);
  const allocator: string = await vault.allocator(at());
  const ledger = contract("FusionFeeAllocator", allocator, provider);
  const avantis: string = await ledger.avantis(at());
  const strategy = contract("AvantisStrategy", avantis, provider);
  const operator = await provider.getSigner(m.operator);
  const guardian = await provider.getSigner(m.guardian);
  const erc20 = ["function balanceOf(address) view returns(uint256)", "function allowance(address,address) view returns(uint256)"];
  const usdc = new Contract(m.tokens.usdc, erc20, provider);
  const savings = new Contract(m.tokens.avUSDC, [
    ...erc20, "function previewDeposit(uint256) view returns(uint256)", "function previewRedeem(uint256) view returns(uint256)",
  ], provider);
  const routeConfigHash: string = await ledger.routeConfigHash(at());
  assert.equal(await strategy.savings(at()), m.tokens.avUSDC);

  async function snapshot(): Promise<Record<string, bigint>> {
    const state: Record<string, bigint> = {
      allocatorUSDC: await usdc.balanceOf(allocator, at()),
      avantisIdle: await ledger.idle(0, at()),
      shares: await savings.balanceOf(avantis, at()), accounted: await strategy.accountedShares(at()),
      basis: await strategy.costBasis(at()), realizedCost: await strategy.realizedCost(at()),
      realizedProceeds: await strategy.realizedProceeds(at()),
      strategyApproval: await usdc.allowance(allocator, avantis, at()),
      vaultApproval: await usdc.allowance(avantis, m.tokens.avUSDC, at()),
    };
    assert.deepEqual([await ledger.idle(1, at()), await ledger.idle(2, at())], [0n, 0n]);
    assert.equal(state.allocatorUSDC, state.avantisIdle);
    assert.equal(state.shares, state.accounted);
    assert.equal(state.strategyApproval + state.vaultApproval, 0n);
    return state;
  }

  async function expiry() {
    const block = await provider.getBlock(ctx.blockTag);
    assert(block);
    return block.timestamp + 300;
  }

  let before = await snapshot();
  function record(name: string, after: Record<string, bigint>) {
    const delta: Record<string, bigint> = {};
    for (const key of Object.keys(after)) delta[key] = after[key] - before[key];
    ctx.evidence[name] = { before, after, delta };
    before = after;
    return delta;
  }
  const base = { allocator, avantis, vaultAddress, routeConfigHash };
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
  yield { name: "pause-Avantis", signer: guardian, to: allocator,
    data: ledger.interface.encodeFunctionData("setPaused", [0, true]), review: { ...base, route: 0, paused: true } };
  assert.equal(await ledger.paused(0, at()), true);
  record("pause-Avantis", await snapshot());
}

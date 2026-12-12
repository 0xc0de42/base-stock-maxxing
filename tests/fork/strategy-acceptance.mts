/** The runner advances blockTag only after reconciling a confirmed receipt.
 * Historical reads reproduce the same review and evidence on a later restart. */
import assert from "node:assert/strict";
import { Contract, type TransactionReceipt } from "ethers";
import { contract, type Context } from "../../scripts/contracts/strategy-manifest.mts";
import { feeOracle } from "../../scripts/contracts/strategy-fork-oracle.cts";
import type { Step } from "../../scripts/contracts/strategy-journal.mts";
import { venues } from "../../scripts/contracts/strategy-venues.mts";

const SHARE = 10n ** 18n;
const BPS = 10_000n;
type Steps<T = void> = AsyncGenerator<Step, T, TransactionReceipt>;
const empty = {
  supply: 0n, creatorShares: 0n, buyerShares: 0n, collateral: 0n, basket: 0n,
  creator: 0n, protocol: 0n, avantis: 0n, llp: 0n, hlp: 0n, llpSent: 0n, hlpSent: 0n,
};
type Ledger = typeof empty;
type Portfolio = { address: string; vault: Contract; escrow: Contract; allocator: Contract };

function event(receipt: TransactionReceipt, source: Contract, name: string, expected: unknown[]) {
  const logs = receipt.logs.filter(log => log.address === source.target &&
    log.topics[0] === source.interface.getEvent(name)?.topicHash);
  assert.equal(logs.length, 1, name);
  const [log] = logs;
  assert.deepEqual([...source.interface.decodeEventLog(name, log.data, log.topics)], expected, name);
  return log.index;
}

function grossFor(principal: bigint, rate: number) {
  const scale = 100_000_000n;
  const divisor = scale - BigInt(rate);
  return (principal * scale + divisor - 1n) / divisor;
}

function difference(before: Record<string, bigint>, after: Record<string, bigint>) {
  return Object.fromEntries(Object.entries(after).map(([key, amount]) => [key, amount - before[key]]));
}

export async function* acceptance(ctx: Context): Steps {
  const { manifest: m, provider, evidence } = ctx;
  const factory = contract("FusionStrategyFactory", m.factory, provider);
  const token = m.tokens.usdc;
  const usdc = new Contract(token, [
    "function balanceOf(address) view returns(uint256)",
    "function approve(address,uint256) returns(bool)",
    "function allowance(address,address) view returns(uint256)",
  ], provider);
  const at = () => ({ blockTag: ctx.blockTag });
  const balance = (account: string): Promise<bigint> => usdc.balanceOf(account, at());
  const allowance = (owner: string, spender: string): Promise<bigint> => usdc.allowance(owner, spender, at());
  const slip = BigInt(m.slippageBps);
  async function deadline() {
    const block = await provider.getBlock(ctx.blockTag);
    assert(block);
    return block.timestamp + 600;
  }

  // USDC is the sole constituent. Accounted collateral and retained basket
  // cash are distinct entries in the same physical balance.
  async function ledger({ address, vault, escrow, allocator }: Portfolio): Promise<Ledger> {
    const read = at();
    const l: Ledger = {
      supply: await vault.totalSupply(read), creatorShares: await vault.balanceOf(m.creator, read),
      buyerShares: await vault.balanceOf(m.buyer, read), collateral: await vault.collateralBalance(token, read),
      basket: await vault.cashBalance(read), creator: await escrow.owed(m.creator, token, read),
      protocol: await escrow.owed(m.protocol, token, read), avantis: await allocator.idle(0, read),
      llp: await allocator.idle(1, read), hlp: await allocator.idle(2, read),
      llpSent: await allocator.dispatched(1, read), hlpSent: await allocator.dispatched(2, read),
    };
    assert.equal(l.supply, l.creatorShares + l.buyerShares);
    assert.equal(await balance(address), l.collateral + l.basket);
    assert.equal(await balance(await escrow.getAddress()), l.creator + l.protocol);
    assert.equal(await balance(await allocator.getAddress()), l.avantis + l.llp + l.hlp);
    return l;
  }

  async function* approve(name: string, owner: string, spender: string, amount: bigint): Steps {
    const before = await allowance(owner, spender);
    assert.equal(before, 0n);
    assert(await balance(owner) >= amount);
    yield { name, signer: await provider.getSigner(owner), to: token,
      data: usdc.interface.encodeFunctionData("approve", [spender, amount]), review: { spender, amount } };
    const after = await allowance(owner, spender);
    assert.equal(after, amount);
    evidence[name] = { before, after, delta: after - before };
  }

  async function settle(p: Portfolio, receipt: TransactionReceipt, name: string, before: Ledger,
    holder: string, walletBefore: bigint, shares: bigint, collateral: bigint, cash: bigint,
    isBuy: boolean, gross: bigint, weights: readonly number[], cap: bigint) {
    const final = !isBuy && shares === before.supply;
    const after = await ledger(p);
    const walletAfter = await balance(holder);
    const debit = walletBefore - walletAfter;
    // Derive purchases from the actual wallet debit. For sales reconstruct
    // gross proceeds from the released backing before computing the tax.
    const measured = isBuy ? debit : before.collateral - after.collateral + cash;
    assert.equal(measured, gross);
    const fee = feeOracle(measured, BigInt(isBuy ? m.depositRate : m.withdrawalRate), weights.map(BigInt), final);
    assert.equal(gross, collateral + cash + (isBuy ? fee.totalFee : 0n));
    if (!isBuy) {
      assert.equal(-debit, gross - fee.totalFee);
    } else {
      assert(gross * (BPS + slip) <= cap * BPS);
      assert.equal(await allowance(holder, before.supply === 0n ? m.factory : p.address), 0n);
    }
    const direction = isBuy ? 1n : -1n;
    const delta: Ledger = {
      supply: direction * shares, creatorShares: holder === m.creator ? direction * shares : 0n,
      buyerShares: holder === m.buyer ? direction * shares : 0n, collateral: direction * collateral,
      basket: direction * cash + fee.basket, creator: fee.creator, protocol: fee.protocol,
      avantis: fee.avantis, llp: fee.llp, hlp: fee.hlp, llpSent: 0n, hlpSent: 0n,
    };
    assert.deepEqual(difference(before, after), delta, name);
    assert.equal(await p.vault.closed(at()), final);
    const feeLog = event(receipt, p.vault, "FeeAllocated", [holder, isBuy, gross, fee.totalFee,
      fee.protocol, fee.basket, fee.creator, fee.avantis, fee.llp, fee.hlp]);
    evidence[name] = { vault: p.address, feeLog, gross, fee, before, after, delta,
      wallet: { holder, before: walletBefore, after: walletAfter, delta: -debit },
      refund: isBuy ? cap - gross : 0n, closed: final };
    return after;
  }

  async function* launch(index: 0 | 1): Steps<Portfolio> {
    const name = index === 0 ? "strategy-launch" : "control-launch";
    const weights = index === 0 ? m.weights : m.control;
    const salt = m.salts[index];
    const cap = BigInt(m.cap);
    const amount = 4_850_000n;
    const gross = grossFor(amount, m.depositRate);
    assert(gross * (BPS + slip) <= cap * BPS);
    const shares = amount * 10n ** 12n;
    const address: string = await factory.predictVault(m.creator, salt, at());
    assert.equal(await provider.getCode(address, ctx.blockTag), "0x");
    assert.equal(await balance(address), 0n);
    yield* approve(name + "-approval", m.creator, m.factory, cap);
    const creation = {
      name, symbol: index === 0 ? "FIVE" : "CTRL", salt, metadataURI: "", assets: [token], amounts: [amount],
      maxQuote: cap, deadline: await deadline(),
      fees: { depositRate: m.depositRate, withdrawalRate: m.withdrawalRate, accumulationBps: weights[0] },
    };
    const wallet = await balance(m.creator);
    const receipt = yield { name, signer: await provider.getSigner(m.creator), to: m.factory,
      data: factory.interface.encodeFunctionData("createPortfolio", [creation, weights]),
      review: { creation, weights, address, shares, gross, refund: cap - gross, slippageBps: slip } };
    const createdLog = event(receipt, factory, "PortfolioCreated", [m.creator, address, address, shares, gross]);
    assert.equal(await factory.vaultOf(address, at()), address);
    assert.equal(await factory.isVault(address, at()), true);
    const vault = contract("FusionStrategyVault", address, provider);
    assert.equal(await vault.creator(at()), m.creator);
    const allocator = contract("FusionFeeAllocator", await vault.allocator(at()), provider);
    const escrow = contract("VaultFeeEscrow", await vault.feeEscrow(at()), provider);
    const p = { address, vault, escrow, allocator };
    assert.equal(await allocator.vault(at()), address);
    for (const [i, weight] of weights.entries()) assert.equal(await allocator.weights(i, at()), BigInt(weight));
    const seed = await settle(p, receipt, name, empty, m.creator, wallet, shares, amount, 0n, true, gross, weights, cap);
    assert(seed.avantis < m.thresholds[0] && seed.llp < m.thresholds[1] && seed.hlp < m.thresholds[2]);
    evidence[name + "-bindings"] = { address, createdLog, allocator: allocator.target, escrow: escrow.target,
      routeConfigHash: await allocator.routeConfigHash(at()), weights, thresholds: m.thresholds };
    return p;
  }

  const p = yield* launch(0);
  const control = yield* launch(1);
  assert.notEqual(p.address, control.address);
  assert.notEqual(p.allocator.target, control.allocator.target);
  assert.notEqual(p.escrow.target, control.escrow.target);
  const reference = await ledger(control);

  async function* trade(name: string, isBuy: boolean, shares: bigint, holder = m.buyer): Steps {
    const before = await ledger(p);
    const [collateral]: readonly bigint[] = isBuy ? await p.vault.previewDeposit(shares, at())
      : await p.vault.previewRedeem(shares, at());
    const cash: bigint = await p.vault.previewCash(shares, isBuy, at());
    const gross = isBuy ? grossFor(collateral + cash, m.depositRate) : collateral + cash;
    const [preview, allocations] = await p.vault.previewAllocation(gross, isBuy, shares, at());
    const fee = feeOracle(gross, BigInt(isBuy ? m.depositRate : m.withdrawalRate),
      m.weights.map(BigInt), !isBuy && before.supply === shares);
    assert.deepEqual([...preview], [fee.totalFee, fee.protocol, fee.creator, fee.basket]);
    assert.deepEqual([...allocations], [fee.avantis, fee.llp, fee.hlp]);
    const bound = isBuy ? (gross * (BPS + slip) + BPS - 1n) / BPS : (gross - fee.totalFee) * (BPS - slip) / BPS;
    if (isBuy) yield* approve(name + "-approval", holder, p.address, bound);
    const wallet = await balance(holder);
    const expiry = await deadline();
    const receipt = yield { name, signer: await provider.getSigner(holder), to: p.address,
      data: p.vault.interface.encodeFunctionData(isBuy ? "depositQuote" : "redeemQuote", [shares, bound, expiry]),
      review: { shares, gross, fee, expiry, slippageBps: slip, ...(isBuy ? { maxQuote: bound } : { minQuote: bound }) } };
    await settle(p, receipt, name, before, holder, wallet, shares, collateral, cash, isBuy, gross, m.weights, bound);
  }

  yield* trade("batch-buy", true, 480n * SHARE);
  yield* trade("batch-sale", false, 30n * SHARE);
  const before = await ledger(p);
  assert(before.avantis >= m.thresholds[0] && before.llp >= m.thresholds[1] && before.hlp >= m.thresholds[2]);
  const wallet = await balance(m.creator);
  const claim = yield { name: "creator-claim", signer: await provider.getSigner(m.creator),
    to: await p.escrow.getAddress(), data: p.escrow.interface.encodeFunctionData("claimFor", [m.creator, token]),
    review: { recipient: m.creator, token, amount: before.creator } };
  const log = event(claim, p.escrow, "Claimed", [m.creator, token, m.creator, before.creator]);
  const after = await ledger(p);
  assert.deepEqual(after, { ...before, creator: 0n });
  const received = await balance(m.creator);
  assert.equal(received - wallet, before.creator);
  evidence["creator-claim"] = { before, after, log, delta: difference(before, after),
    wallet: { before: wallet, after: received, delta: received - wallet } };

  yield* venues(ctx, p.address);
  const outstanding = await ledger(p);
  assert.deepEqual(outstanding, { ...after, avantis: outstanding.avantis, llp: 0n, hlp: 0n,
    llpSent: after.llp, hlpSent: after.hlp });
  assert.equal(await p.allocator.paused(1, at()), true);
  yield* trade("outstanding-buy", true, SHARE);
  yield* trade("outstanding-sale", false, (await ledger(p)).buyerShares);
  yield* trade("final-exit", false, (await ledger(p)).creatorShares, m.creator);
  const closed = await ledger(p);
  assert.equal(closed.supply + closed.collateral + closed.basket, 0n);
  assert.deepEqual(await ledger(control), reference);
  evidence.isolation = { control: control.address, controlUnchanged: reference, closed };
}

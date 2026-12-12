import assert from "node:assert/strict";
import { Contract, Interface, ZeroAddress, keccak256, type TransactionReceipt } from "ethers";
import { z } from "zod";
import { STRATEGY_FACTORY_ABI, STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { feeOracle } from "../../scripts/contracts/strategy-fork-oracle.cts";
import { address } from "../../scripts/contracts/strategy-journal.mts";
import { contract } from "../../scripts/contracts/strategy-manifest.mts";
import { erc20, policy, type Context } from "../../scripts/contracts/v6-operator-config.mts";
import { receiptDetails } from "../../scripts/contracts/v6-operator-journal.mts";

export function event(receipt: TransactionReceipt, source: Contract, name: string) {
  const logs = receipt.logs.filter(l => l.address === source.target && l.topics[0] === source.interface.getEvent(name)?.topicHash);
  assert.equal(logs.length, 1, name);
  const [log] = logs;
  return source.interface.decodeEventLog(name, log.data, log.topics).toArray(true);
}

const transfer = new Interface(["event Transfer(address indexed from,address indexed to,uint256 value)"]);
function transferred(receipt: TransactionReceipt, token: string, from: string, to: string) {
  const topics = transfer.encodeFilterTopics("Transfer", [from, to]);
  return receipt.logs.filter(log => log.address === token && topics.every((topic, i) => log.topics[i] === topic))
    .reduce((total, log) => total + z.bigint().parse(transfer.decodeEventLog("Transfer", log.data, log.topics)[2]), 0n);
}

async function portfolio(ctx: Context, target: string, blockTag: number) {
  const { provider, settings: { manifest: m, protocol, routes } } = ctx;
  const at = { blockTag };
  const factory = new Contract(m.contracts.factory, STRATEGY_FACTORY_ABI, provider);
  const vault = new Contract(target, [...STRATEGY_VAULT_ABI, "event Closed()"], provider);
  assert.equal(await factory.isVault(target, at), true);
  assert.equal(await factory.vaultOf(target, at), target);
  assert.equal(await vault.factory(at), m.contracts.factory);
  assert.equal(await vault.executor(at), m.contracts.executor);
  assert.equal(await vault.funded(at), true);
  assert.equal(await vault.closed(at), false);
  assert.equal(await vault.settlementToken(at), m.settlementToken);
  assert.equal(await vault.protocolRecipient(at), protocol);
  const creator = address.parse(await vault.creator(at));
  const assets = [...await vault.constituents(at)];
  const allocator = contract("FusionFeeAllocator", address.parse(await vault.allocator(at)), provider);
  const escrow = contract("VaultFeeEscrow", address.parse(await vault.feeEscrow(at)), provider);
  assert.equal(await escrow.vault(at), target);
  assert.equal(await escrow.settlement(at), m.settlementToken);
  assert.equal(await escrow.protocolRecipient(at), protocol);
  assert.equal(await escrow.creatorRecipient(at), creator);
  assert.equal(await allocator.vault(at), target);
  assert.equal(await allocator.settlement(at), m.settlementToken);
  assert.equal(await allocator.routeConfigHash(at), m.routeConfigHash);
  assert.equal(await allocator.operator(at), routes.operator);
  assert.equal(await allocator.guardian(at), routes.guardian);
  for (const i of [0, 1, 2]) {
    assert.equal(await allocator.threshold(i, at), routes.thresholds[i]);
    assert.equal(await allocator.maxAmount(i, at), routes.maxAmounts[i]);
    if (i > 0) assert.equal(await allocator.maxBridgeFee(i - 1, at), routes.maxBridgeFees[i - 1]);
  }
  const weights = await Promise.all([0, 1, 2, 3, 4].map(async i => z.bigint().parse(await allocator.weights(i, at))));
  const fees = z.tuple([z.bigint(), z.bigint(), z.bigint()]).parse(await vault.fees(at));
  assert.equal(weights[0], fees[2]);
  const avantis = address.parse(await allocator.avantis(at));
  const dispatcher = address.parse(await allocator.dispatcher(at));
  return { target, creator, assets, vault, allocator, escrow, weights, fees, avantis, dispatcher };
}
export type Portfolio = Awaited<ReturnType<typeof portfolio>>;

export async function ledger(ctx: Context, p: Portfolio, blockTag = ctx.blockTag) {
  const { provider, settings: { tokens, protocol } } = ctx;
  const { target, vault, allocator, escrow, assets } = p;
  const usdc = erc20(provider, tokens.usdc);
  const at = { blockTag };
  const [supply, basket, closed, creator, treasury, idle, dispatched, collateral, balances, cash, claims, credit] =
    await Promise.all([
      vault.totalSupply(at), vault.cashBalance(at), vault.closed(at),
      escrow.owed(p.creator, tokens.usdc, at), escrow.owed(protocol, tokens.usdc, at),
      Promise.all([0, 1, 2].map(async i => z.bigint().parse(await allocator.idle(i, at)))),
      Promise.all([1, 2].map(async i => z.bigint().parse(await allocator.dispatched(i, at)))),
      Promise.all(assets.map(asset => vault.collateralBalance(asset, at))),
      Promise.all(assets.map(asset => erc20(provider, asset).balanceOf(target, at))),
      usdc.balanceOf(target, at), usdc.balanceOf(escrow.target, at), usdc.balanceOf(allocator.target, at),
    ]);
  assert.equal(closed, supply === 0n);
  assert.equal(cash, basket + (collateral[assets.indexOf(tokens.usdc)] ?? 0n));
  assert.deepEqual(balances, assets.map((asset, i) => collateral[i] + (asset === tokens.usdc ? basket : 0n)));
  assert.equal(claims, creator + treasury);
  assert.equal(credit, idle[0] + idle[1] + idle[2]);
  return { supply, basket: z.bigint().parse(basket), closed: z.boolean().parse(closed), collateral, balances,
    cash, creator: z.bigint().parse(creator), protocol: z.bigint().parse(treasury), claims, idle, dispatched, credit };
}

const quantities = z.array(z.bigint().positive()).min(1);
const movement = z.tuple([address, z.bigint().positive(), z.bigint().positive(), quantities]);

// Never use the child's gross as a second debit to the end user's wallet.
async function settlement(ctx: Context, p: Portfolio, receipt: TransactionReceipt, holder: string, buy: boolean, launch: boolean) {
  const { target, vault, assets, weights } = p;
  const { blockNumber } = receipt;
  const at = { blockTag: blockNumber - 1 };
  const [owner, shares, quote, amounts] = movement.parse(event(receipt, vault, buy ? "Deposited" : "Redeemed"));
  assert.equal(owner, holder);
  const after = await ledger(ctx, p, blockNumber);
  const zeros = assets.map(() => 0n);
  const before = launch ? {
    supply: 0n, basket: 0n, closed: false, collateral: zeros, balances: zeros, cash: 0n,
    creator: 0n, protocol: 0n, claims: 0n, idle: [0n, 0n, 0n], dispatched: [0n, 0n], credit: 0n,
  } : await ledger(ctx, p, at.blockTag);
  const direction = buy ? 1n : -1n;
  const cash = launch ? 0n : z.bigint().parse(await vault.previewCash(shares, buy, at));
  const gross = z.bigint().positive().parse(event(receipt, vault, "FeeAllocated")[2]);
  const finalExit = !buy && before.supply === shares;
  const rate = p.fees[buy ? 0 : 1];
  const fee = feeOracle(gross, rate, weights, finalExit);
  const credits = [fee.avantis, fee.llp, fee.hlp];
  assert.equal(quote, buy ? gross : gross - fee.totalFee);
  const usdc = ctx.settings.tokens.usdc;
  const debit = transferred(receipt, usdc, holder, target);
  const refund = transferred(receipt, usdc, target, holder);
  assert.equal(debit - refund, direction * quote);
  assert.equal(transferred(receipt, usdc, target, await p.escrow.getAddress()), fee.creator + fee.protocol);
  assert.equal(transferred(receipt, usdc, target, await p.allocator.getAddress()), fee.avantis + fee.llp + fee.hlp);
  assert.equal(transferred(receipt, target, buy ? ZeroAddress : holder, buy ? holder : ZeroAddress), shares);
  assert.deepEqual(event(receipt, vault, "FeeCharged"),
    [holder, buy, gross, fee.totalFee, fee.protocol, fee.creator, fee.basket]);
  assert.deepEqual(event(receipt, vault, "FeeAllocated"),
    [holder, buy, gross, fee.totalFee, fee.protocol, fee.basket, fee.creator, ...credits]);
  if (launch) {
    for (const account of [target, await p.allocator.getAddress(), await p.escrow.getAddress()]) {
      assert.equal(await ctx.provider.getCode(account, at.blockTag), "0x");
      assert.equal(await erc20(ctx.provider, usdc).balanceOf(account, at), 0n);
    }
    for (const asset of assets) assert.equal(await erc20(ctx.provider, asset).balanceOf(target, at), 0n);
    assert.equal(shares, (gross - fee.totalFee) * 10n ** 12n);
  } else {
    assert.deepEqual(amounts, [...await (buy ? vault.previewDeposit(shares, at) : vault.previewRedeem(shares, at))]);
    const preview = await vault.previewAllocation(gross, buy, shares, at);
    assert.deepEqual(preview.toArray(true), [[fee.totalFee, fee.protocol, fee.creator, fee.basket], credits]);
  }
  const holderBefore = launch ? 0n : await vault.balanceOf(holder, at);
  const holderAfter = await vault.balanceOf(holder, { blockTag: blockNumber });
  assert.equal(holderAfter - holderBefore, direction * shares);
  assert.equal(after.supply - before.supply, direction * shares);
  assert.equal(after.basket - before.basket, direction * cash + fee.basket);
  assert.equal(after.creator - before.creator, fee.creator);
  assert.equal(after.protocol - before.protocol, fee.protocol);
  assert.deepEqual(after.dispatched, before.dispatched);
  assert.deepEqual(after.idle.map((v, i) => v - before.idle[i]), credits);
  assert.equal(after.closed, finalExit);
  const deltas = assets.map((asset, i) => ({
    asset, collateral: after.collateral[i] - before.collateral[i], balance: after.balances[i] - before.balances[i],
  }));
  assert.deepEqual(deltas.map(d => d.collateral), amounts.map(v => direction * v));
  if (finalExit) {
    assert.deepEqual(event(receipt, vault, "Closed"), []);
    const ordinary = feeOracle(gross, rate, weights);
    assert(ordinary.basket > 0n);
    assert.deepEqual(fee, { ...ordinary, creator: ordinary.creator + ordinary.basket, basket: 0n });
    ctx.checks.finalFee = { ordinary, settled: fee, redirectedToCreator: ordinary.basket };
  }
  return { hash: receipt.hash, blockNumber, blockHash: receipt.blockHash, target, holder, buy,
    shares, holderBefore, holderAfter, amounts, gross, quote, debit, credit: refund, cash, fee, deltas, before, after };
}

export async function checkTrade(ctx: Context, name: string, p: Portfolio, leaf: Portfolio,
  receipt: TransactionReceipt, buy: boolean, bound: bigint, launch = false) {
  const { tokens, manifest } = ctx.settings;
  const usdc = erc20(ctx.provider, tokens.usdc);
  const holder = receipt.from;
  const parent = await settlement(ctx, p, receipt, holder, buy, launch);
  const before = await usdc.balanceOf(holder, { blockTag: receipt.blockNumber - 1 });
  const after = await usdc.balanceOf(holder, { blockTag: receipt.blockNumber });
  assert.equal(after - before, buy ? -parent.quote : parent.quote);
  assert(buy ? parent.quote <= bound : parent.quote >= bound);
  if (buy) {
    assert.equal(parent.debit, bound);
    const spender = launch ? manifest.contracts.factory : p.target;
    const allowance = await usdc.allowance(holder, spender, { blockTag: receipt.blockNumber - 1 });
    assert(allowance >= bound);
    assert.equal(await usdc.allowance(holder, spender, { blockTag: receipt.blockNumber }),
      allowance === (1n << 256n) - 1n ? allowance : allowance - bound);
  }
  const childIndex = p.assets.indexOf(leaf.target);
  if (childIndex >= 0) {
    const child = await settlement(ctx, leaf, receipt, p.target, buy, false);
    assert.equal(child.shares, parent.amounts[childIndex]);
    ctx.checks[name + "-child"] = child;
  }
  ctx.checks[name] = { ...parent, wallet: { before, after, delta: after - before }, bound,
    ...(buy ? { refund: bound - parent.quote } : {}) };
  return parent;
}

async function signed(ctx: Context, hash: string, from: string, to: string) {
  const [tx, receipt] = await Promise.all([ctx.provider.getTransaction(hash), ctx.provider.getTransactionReceipt(hash)]);
  assert(tx && receipt && tx.chainId === 31337n && tx.value === 0n && tx.from === from && tx.to === to);
  assert(receipt.status === 1 && receipt.hash === hash && tx.hash === hash && tx.blockHash === receipt.blockHash);
  assert.equal(receipt.from, from);
  assert.equal(receipt.to, to);
  const block = await ctx.provider.getBlock(receipt.blockNumber);
  assert(block && block.hash === receipt.blockHash && block.number <= ctx.blockTag);
  return { receipt, tx, timestamp: BigInt(block.timestamp) };
}

export async function browser(ctx: Context) {
  const { launches: l, manifest: m, fixture, buyer, routes } = ctx.settings;
  const factory = new Contract(m.contracts.factory, STRATEGY_FACTORY_ABI, ctx.provider);
  const first = await signed(ctx, l.parentTx, l.creator, m.contracts.factory);
  const second = await signed(ctx, l.controlTx, l.creator, m.contracts.factory);
  assert(first.receipt.blockNumber > m.deploymentBlock && second.receipt.blockNumber > first.receipt.blockNumber);
  const leaf = await portfolio(ctx, fixture.leaf, first.receipt.blockNumber - 1);
  assert.equal(await leaf.vault.nestingDepth({ blockTag: first.receipt.blockNumber - 1 }), 0n);
  assert(leaf.assets.length > 0);
  async function launch(label: "parent" | "control", { tx, receipt, timestamp }: typeof first) {
    ctx.stage = label + "-launch";
    const at = { blockTag: receipt.blockNumber };
    const p = await portfolio(ctx, l[label], receipt.blockNumber);
    const args = factory.interface.decodeFunctionData("createPortfolio", tx.data);
    assert.equal(factory.interface.encodeFunctionData("createPortfolio", args), tx.data);
    const [c, decoded] = args;
    assert.equal(await factory.predictVault(l.creator, c.salt, at), p.target);
    assert.equal(p.creator, l.creator);
    assert.deepEqual(p.assets, [...c.assets]);
    assert.deepEqual(p.fees, [...c.fees]);
    assert.equal(c.maxQuote, policy.seedCap);
    assert(c.deadline >= timestamp);
    assert.deepEqual(p.weights, policy[label].map(BigInt));
    assert.deepEqual([...decoded], p.weights);
    assert.deepEqual(event(receipt, p.allocator, "Configured"),
      [p.target, m.routeConfigHash, m.settlementToken, p.weights, p.avantis, p.dispatcher]);
    const seed = await checkTrade(ctx, ctx.stage, p, leaf, receipt, true, c.maxQuote, true);
    assert(seed.gross * 10100n <= policy.seedCap * 10000n);
    assert.deepEqual(seed.amounts, [...c.amounts]);
    assert.deepEqual(event(receipt, factory, "PortfolioCreated"), [l.creator, p.target, p.target, seed.shares, seed.gross]);
    if (label === "parent") {
      assert.deepEqual([...p.assets].sort(), [fixture.stock, fixture.clanker, fixture.leaf].sort());
      assert(seed.after.idle.every((credit, i) => credit > 0n && credit < routes.thresholds[i]));
      assert(p.avantis !== ZeroAddress && p.dispatcher !== ZeroAddress);
    } else {
      assert(!p.assets.includes(l.parent) && !p.assets.includes(fixture.leaf));
      assert.equal(p.avantis, ZeroAddress);
      assert.equal(p.dispatcher, ZeroAddress);
    }
    ctx.checks[label + "-binding"] = {
      ...receiptDetails(receipt), calldataHash: keccak256(tx.data), nonce: tx.nonce, assets: p.assets,
      salt: c.salt, reviewed: policy[label], decoded: [...decoded], stored: p.weights, fees: p.fees,
      allocator: p.allocator.target, escrow: p.escrow.target, avantis: p.avantis, dispatcher: p.dispatcher,
    };
    return { p, salt: c.salt, initial: seed.after };
  }
  const parent = await launch("parent", first);
  const control = await launch("control", second);
  assert.notEqual(parent.salt, control.salt);
  assert.equal(new Set([parent.p, control.p, leaf].flatMap(p => [p.allocator.target, p.escrow.target])).size, 6);
  assert.deepEqual(await ledger(ctx, control.p), control.initial);

  ctx.stage = "browser-trades";
  const { vault, target } = parent.p;
  const logs = await ctx.provider.getLogs({
    address: target, fromBlock: first.receipt.blockNumber + 1, toBlock: ctx.blockTag,
    topics: [["Deposited", "Redeemed"].map(name => z.string().parse(vault.interface.getEvent(name)?.topicHash))],
  });
  let partial = false;
  let bought = false;
  let expected = parent.initial;
  for (const [index, log] of logs.entries()) {
    const { tx, receipt, timestamp } = await signed(ctx, log.transactionHash, buyer, target);
    const call = vault.interface.parseTransaction({ data: tx.data });
    assert(call && ["depositQuote", "redeemQuote"].includes(call.name));
    assert.equal(vault.interface.encodeFunctionData(call.name, call.args), tx.data);
    const [shares, bound, deadline] = call.args;
    assert(deadline >= timestamp && bound > 0n);
    const label = "browser-trade-" + index;
    const buy = call.name === "depositQuote";
    const trade = await checkTrade(ctx, label, parent.p, leaf, receipt, buy, bound);
    assert.equal(trade.shares, shares);
    assert.deepEqual(trade.before, expected);
    expected = trade.after;
    if (buy) bought = true;
    else if (bought && trade.holderAfter > 0n) partial = true;
    ctx.checks[label + "-receipt"] = { ...receiptDetails(receipt), nonce: tx.nonce, calldataHash: keccak256(tx.data) };
  }
  assert.deepEqual(await ledger(ctx, parent.p), expected);
  return { parent: parent.p, control: control.p, reference: control.initial, leaf, partial };
}
export type Scenario = Awaited<ReturnType<typeof browser>>;

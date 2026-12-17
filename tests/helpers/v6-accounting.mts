import assert from "node:assert/strict";
import { Contract, Interface, ZeroAddress, type TransactionReceipt } from "ethers";
import { ALLOCATOR_ABI, INDEX_ERC20_ABI, STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { feeOracle } from "../../scripts/contracts/strategy-fork-oracle.cts";
import { addressValue, arrayValue, bigintValue } from "./assert-values.cts";
import { transferArgs } from "./event-args.cts";
import { type BrowserFork } from "./v6-fork.mts";
import type { receiptOf } from "./v6-journal.mts";
import type { Review } from "./v6-review.mts";
import { executionFlows } from "./preset-swaps.mts";
import { creation } from "./v6-wallet.mts";

const transfers = new Interface(["event Transfer(address indexed from,address indexed to,uint256 value)"]);
const escrowAbi = ["function owed(address,address) view returns(uint256)", "function totalOwed() view returns(uint256)",
  "function vault() view returns(address)", "function settlement() view returns(address)",
  "function protocolRecipient() view returns(address)", "function creatorRecipient() view returns(address)"];

function event(receipt: TransactionReceipt, contract: Contract, name: string) {
  const topic = contract.interface.getEvent(name)?.topicHash;
  assert(topic);
  const logs = receipt.logs.filter(item => item.address === contract.target && item.topics[0] === topic);
  assert.equal(logs.length, 1, name);
  return contract.interface.decodeEventLog(name, logs[0].data, logs[0].topics).toArray(true);
}

function transferred(receipt: TransactionReceipt, token: string, from: string, to: string) {
  const topic = transfers.getEvent("Transfer")?.topicHash;
  return receipt.logs.filter(log => log.address === token && log.topics[0] === topic)
    .map(log => transferArgs(transfers, log)).filter(tx => tx.from === from && tx.to === to)
    .reduce((sum, tx) => sum + tx.value, 0n);
}

async function portfolio(fork: BrowserFork, address: string, blockTag: number) {
  const { rpc, factory, identity } = fork;
  const { manifest, protocol, fixture } = identity;
  const at = { blockTag };
  const vault = new Contract(address, STRATEGY_VAULT_ABI, rpc);
  const creator = addressValue(await vault.creator(at));
  const escrow = new Contract(addressValue(await vault.feeEscrow(at)), escrowAbi, rpc);
  const allocator = new Contract(addressValue(await vault.allocator(at)), ALLOCATOR_ABI, rpc);
  const bindings = await Promise.all([
    factory.isVault(address, at), factory.vaultOf(address, at), vault.factory(at), vault.executor(at),
    vault.settlementToken(at), vault.protocolRecipient(at), vault.funded(at), vault.closed(at),
    escrow.vault(at), escrow.settlement(at), escrow.creatorRecipient(at), escrow.protocolRecipient(at),
    allocator.vault(at), allocator.settlement(at), allocator.operator(at), allocator.guardian(at), allocator.routeConfigHash(at),
  ]);
  assert.deepEqual(bindings, [
    true, address, manifest.contracts.factory, manifest.contracts.executor, manifest.settlementToken, protocol, true, false,
    address, manifest.settlementToken, creator, protocol,
    address, manifest.settlementToken, fixture.operator, fixture.guardian, manifest.routeConfigHash,
  ]);
  const assets = arrayValue(await vault.constituents(at)).map(addressValue);
  assert(assets.length > 0 && new Set(assets).size === assets.length, "Expected real underlying markets");
  const weights = await Promise.all([0, 1, 2, 3, 4].map(async i => bigintValue(await allocator.weights(i, at))));
  const [buyRate, sellRate, basket] = arrayValue(await vault.fees(at)).map(bigintValue);
  assert.equal(basket, weights[0]);
  return { address, creator, vault, escrow, allocator, weights, assets, buyRate, sellRate };
}
type Portfolio = Awaited<ReturnType<typeof portfolio>>;

// A new clone has no readable storage in the preceding block. Verify code
// absence first, and still read the real pre-launch ERC-20 balances.
async function ledger(fork: BrowserFork, p: Portfolio, holder: string, blockTag: number, fresh = false) {
  const { rpc, cash, identity } = fork;
  const { protocol, manifest } = identity;
  const { address, vault, escrow, allocator, creator } = p;
  const at = { blockTag };
  if (fresh) {
    for (const target of [vault, escrow, allocator]) assert.equal(await rpc.getCode(await target.getAddress(), blockTag), "0x");
  }
  const [supply, shares, basket, protocolClaim, creatorClaim, totalOwed, idle, vaultUSDC, escrowUSDC, allocatorUSDC] =
    await Promise.all([
      fresh ? 0n : vault.totalSupply(at), fresh ? 0n : vault.balanceOf(holder, at), fresh ? 0n : vault.cashBalance(at),
      fresh ? 0n : escrow.owed(protocol, manifest.settlementToken, at),
      fresh ? 0n : escrow.owed(creator, manifest.settlementToken, at), fresh ? 0n : escrow.totalOwed(at),
      Promise.all([0, 1, 2].map(async i => fresh ? 0n : bigintValue(await allocator.idle(i, at)))),
      cash.balanceOf(address, at), cash.balanceOf(escrow.target, at), cash.balanceOf(allocator.target, at),
    ]);

  assert.equal(escrowUSDC, totalOwed);
  assert.equal(totalOwed, protocolClaim + creatorClaim);
  assert.equal(allocatorUSDC, idle[0] + idle[1] + idle[2]);
  const holdings = await Promise.all(p.assets.map(async token => {
    const erc20 = new Contract(token, INDEX_ERC20_ABI, rpc);
    const balance = bigintValue(await erc20.balanceOf(address, at)) - (token === manifest.settlementToken ? bigintValue(basket) : 0n);
    const collateral = fresh ? 0n : bigintValue(await vault.collateralBalance(token, at));
    assert.equal(balance, collateral);
    return { token, collateral, balance };
  }));
  assert.equal(vaultUSDC, bigintValue(basket) + (holdings.find(h => h.token === manifest.settlementToken)?.collateral ?? 0n));
  return { supply: bigintValue(supply), shares: bigintValue(shares), cash: bigintValue(basket),
    protocol: bigintValue(protocolClaim), creator: bigintValue(creatorClaim), idle, holdings };
}

async function movement(fork: BrowserFork, receipt: TransactionReceipt, p: Portfolio, holder: string,
  shares: bigint, buy: boolean, fresh: boolean) {
  const { address, vault, allocator, escrow, weights } = p;
  const usdc = fork.identity.manifest.settlementToken;
  const block = receipt.blockNumber;
  const [before, after] = await Promise.all([
    ledger(fork, p, holder, block - 1, fresh), ledger(fork, p, holder, block),
  ]);
  const [who, quantity, paid, raw] = event(receipt, vault, buy ? "Deposited" : "Redeemed");
  assert.equal(who, holder);
  assert.equal(quantity, shares);
  const amounts = arrayValue(raw).map(bigintValue);
  assert.equal(amounts.length, p.assets.length);
  assert(amounts.every(amount => buy ? amount > 0n : amount >= 0n));
  const sign = buy ? 1n : -1n;
  assert.equal(transferred(receipt, address, buy ? ZeroAddress : holder, buy ? holder : ZeroAddress), shares);
  assert.equal(after.supply - before.supply, sign * shares);
  assert.equal(after.shares - before.shares, sign * shares);
  const holdings = after.holdings.map(({ token, collateral, balance }, i) => {
    const change = { token, collateral: collateral - before.holdings[i].collateral, balance: balance - before.holdings[i].balance };
    assert.equal(change.collateral, sign * amounts[i]);
    assert.equal(change.balance, change.collateral);
    return change;
  });
  const gross = bigintValue(event(receipt, vault, "FeeCharged")[2]);
  const fee = feeOracle(gross, buy ? p.buyRate : p.sellRate, weights);
  const { totalFee, protocol, creator, basket, avantis } = fee;
  assert.deepEqual(event(receipt, vault, "FeeCharged"), [holder, buy, gross, totalFee, protocol, creator, basket]);
  // The last two FeeAllocated fields are reserved legacy V6 slots and stay zero.
  assert.deepEqual(event(receipt, vault, "FeeAllocated"),
    [holder, buy, gross, totalFee, protocol, basket, creator, avantis, 0n, 0n]);
  assert.equal(paid, buy ? gross : gross - totalFee);
  const debit = transferred(receipt, usdc, holder, address);
  const credit = transferred(receipt, usdc, address, holder);
  assert.equal(debit - credit, sign * bigintValue(paid));
  assert.equal(transferred(receipt, usdc, address, await escrow.getAddress()), protocol + creator);
  assert.equal(transferred(receipt, usdc, address, await allocator.getAddress()), avantis);
  const cashShare = fresh ? 0n : (before.cash * shares + (buy ? before.supply - 1n : 0n)) / before.supply;
  assert.equal(after.cash - before.cash, basket + sign * cashShare);
  assert.equal(after.protocol - before.protocol, protocol);
  assert.equal(after.creator - before.creator, creator);
  assert.deepEqual(after.idle.map((value, i) => value - before.idle[i]), [avantis, 0n, 0n]);
  if (!fresh) {
    const at = { blockTag: block - 1 };
    const preview = await vault.previewAllocation(gross, buy, shares, at);
    assert.deepEqual(preview.toArray(true), [[totalFee, protocol, creator, basket], [avantis, 0n, 0n]]);
    const expected = buy ? await vault.previewDeposit(shares, at) : await vault.previewRedeem(shares, at);
    assert.deepEqual(amounts, Array.from(expected));
  }
  return { address, holder, weights, allocator: allocator.target, escrow: escrow.target, before, after,
    holdings, amounts, gross, fee, cashShare, debit, credit, shares };
}

export async function verifySettlement(fork: BrowserFork, { receipt, tx }: Awaited<ReturnType<typeof receiptOf>>,
  review: Review, address: string) {
  const { rpc, factory, cash, identity } = fork;
  const { creator, buyer, fixture, manifest, thresholds } = identity;
  const block = receipt.blockNumber, at = { blockTag: block };
  const creating = "name" in review, buy = review.kind !== "sell";
  const p = await portfolio(fork, address, block);
  const { vault, allocator, weights } = p;
  const holder = creating ? creator : buyer;
  assert.equal(receipt.from, holder);
  assert.equal(receipt.to, creating ? manifest.contracts.factory : address);
  assert.equal(p.creator, creator);
  assert.deepEqual([p.buyRate, p.sellRate], [review.rate, review.rate]);
  assert.deepEqual(weights, review.weights);
  assert.deepEqual(p.assets, review.rows.map(item => item.token));
  const directOnly = review.kind === "control" || (!creating && review.directOnly);
  assert.equal(await vault.nestingDepth(at), directOnly ? 0n : 1n);
  if (creating) {
    const config = creation(tx.data, review);
    assert.equal(address, await factory.predictVault(creator, config.salt, at));
    assert.equal(await vault.metadataURI(at), config.uri);
    assert.equal(await vault.name(at), review.name);
    assert.equal(await vault.symbol(at), review.symbol);
    assert.deepEqual(event(receipt, factory, "PortfolioCreated"), [creator, address, address, review.shares, review.gross]);
    const avantis = await allocator.avantis(at);
    assert.equal(avantis === ZeroAddress, review.kind === "control");
    // The final Configured field is a reserved legacy V6 slot and stays zero.
    assert.deepEqual(event(receipt, allocator, "Configured"),
      [address, manifest.routeConfigHash, manifest.settlementToken, weights, avantis, ZeroAddress]);
  }

  const direct = await movement(fork, receipt, p, holder, review.shares, buy, creating);
  assert.deepEqual(direct.amounts, review.rows.map(item => item.amount));
  assert.equal(direct.gross, review.gross);
  assert.deepEqual(direct.fee, review.fee);
  const before = bigintValue(await cash.balanceOf(holder, { blockTag: block - 1 }));
  const after = bigintValue(await cash.balanceOf(holder, at));
  assert.equal(before - after, direct.debit - direct.credit);
  if (buy) {
    const cap = review.bound;
    assert.equal(direct.debit, cap);
    assert.equal(direct.credit, cap - direct.gross);
    assert(direct.gross * 10_100n <= cap * 10_000n);
  } else {
    assert.equal(direct.debit, 0n);
    assert(direct.credit >= review.bound);
    if (fixture.leaf && !directOnly) assert(direct.after.shares > 0n);
  }
  if (review.kind === "parent") {
    const limits = await Promise.all([0, 1, 2].map(i => allocator.threshold(i, at)));
    assert.deepEqual(limits, thresholds);
    const [avantisIdle, ...reserved] = direct.after.idle;
    assert(avantisIdle > 0n && avantisIdle < thresholds[0]);
    assert.deepEqual(reserved, [0n, 0n]);
  }
  const positions = await Promise.all(p.assets.map(async (asset, i) => ({
    asset, i, nested: await factory.isVault(asset, at) === true,
  })));
  const nested = positions.filter(position => position.nested);
  assert.equal(nested.length === 0, directOnly);
  if (fixture.leaf && !directOnly) assert.deepEqual(nested.map(item => item.asset), [fixture.leaf]);
  const children = await Promise.all(nested.filter(({ i }) => direct.amounts[i] > 0n).map(async ({ asset, i }) => {
    const leaf = await portfolio(fork, asset, block);
    assert.equal(await leaf.vault.nestingDepth(at), 0n);
    const child = await movement(fork, receipt, leaf, address, direct.amounts[i], buy, false);
    assert.equal(child.before.shares, direct.before.holdings[i].balance);
    assert.equal(child.after.shares, direct.after.holdings[i].balance);
    return child;
  }));
  const vaults = [...children, direct];
  const traded = receipt.logs.filter(log => log.topics[0] === vault.interface.getEvent(buy ? "Deposited" : "Redeemed")?.topicHash);
  assert.deepEqual(traded.map(log => log.address), vaults.map(item => item.address));
  assert.equal(children.reduce((sum, child) => sum + child.fee.totalFee, 0n), review.childFee);
  const evidence = { hash: receipt.hash, block, blockHash: receipt.blockHash, wallet: { holder, before, after }, direct,
    children, ...(fixture.leaf && children.length === 1 && { child: children[0] }) };
  return evidence;
}

export function verifyExecution(receipt: TransactionReceipt, result: Awaited<ReturnType<typeof verifySettlement>>,
  manifest: BrowserFork["identity"]["manifest"], buy: boolean) {
  const { direct, children, wallet } = result;
  const { settlementToken, contracts } = manifest;
  const expand = (owner: typeof direct, index: number) => ({
    vault: owner.address, token: owner.holdings[index].token, amount: owner.amounts[index],
  });
  const order = direct.holdings.flatMap(({ token }, i) => {
    const child = children.find(item => item.address === token);
    return child ? child.holdings.map((_, j) => expand(child, j)) : [expand(direct, i)];
  }).filter(item => item.amount > 0n);
  const swaps = executionFlows(receipt, settlementToken, contracts.executor, buy,
    order.filter(item => item.token !== settlementToken));
  const deltas = new Map<string, bigint>();
  for (const log of receipt.logs) {
    if (log.topics[0] !== transfers.getEvent("Transfer")?.topicHash || log.topics.length !== 3) continue;
    const { from, to, value } = transferArgs(transfers, log);
    if (log.address !== settlementToken && log.address !== direct.address) {
      assert(from !== wallet.holder && to !== wallet.holder, "Unexpected wallet token movement");
    }
    if (from === contracts.executor || to === contracts.executor) {
      const delta = (from === contracts.executor ? -value : 0n) + (to === contracts.executor ? value : 0n);
      deltas.set(log.address, (deltas.get(log.address) ?? 0n) + delta);
    }
  }
  for (const [token, delta] of deltas) assert.equal(delta, 0n, "Executor retained " + token);
  const vaults = [direct, ...children];
  for (const vault of vaults) {
    const traded = swaps.legs.filter(leg => leg.vault === vault.address).reduce((sum, leg) => sum + leg.usdc, 0n);
    const held = order.filter(item => item.vault === vault.address && item.token === settlementToken)
      .reduce((sum, item) => sum + item.amount, 0n);
    const nested = vault === direct ? children.reduce((sum, child) =>
      sum + child.gross - (buy ? 0n : child.fee.totalFee), 0n) : 0n;
    assert.equal(traded + held + nested + vault.cashShare, vault.gross - (buy ? vault.fee.totalFee : 0n));
  }
  const fees = vaults.reduce((sum, item) => sum + item.fee.totalFee, 0n);
  const cash = vaults.reduce((sum, item) => sum + item.cashShare, 0n) +
    order.filter(item => item.token === settlementToken).reduce((sum, item) => sum + item.amount, 0n);
  const debit = wallet.before - wallet.after;
  assert.equal(debit, fees + (buy ? 1n : -1n) * (swaps.total + cash));
  return { swaps, executorDeltas: Object.fromEntries(deltas), fees, cash, debit, gasWei: receipt.fee };
}

export async function verifyUnchanged(fork: BrowserFork, control: Awaited<ReturnType<typeof verifySettlement>>, block: number) {
  const p = await portfolio(fork, control.direct.address, block);
  assert.deepEqual(await ledger(fork, p, fork.identity.creator, block), control.direct.after);
}

import assert from "node:assert/strict";
import { Interface, ZeroHash, type Log } from "ethers";
import { transferArgs } from "./event-args.cts";
import { addressValue, bigintValue } from "./assert-values.cts";

const stock = new Interface(["event Swap(address indexed sender,address indexed recipient,int256 amount0,int256 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick)"]);
const v4 = new Interface(["event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)"]);
const erc20 = new Interface(["event Transfer(address indexed from,address indexed to,uint256 value)"]);

// The showcase uses direct pairs with distinct pools. A V4 Swap reports
// caller deltas before hooks. The token transfers give the settled cost.
export function swapFlows(receipt: { logs: readonly Pick<Log, "address" | "topics" | "data" | "index">[] }, usdc: string, buy: boolean) {
  const transfers = receipt.logs.filter(log => log.topics[0] === erc20.getEvent("Transfer")?.topicHash)
    .map(log => ({ token: log.address, ...transferArgs(erc20, log) }));
  const legs = receipt.logs.flatMap(log => {
    const isV4 = log.topics[0] === v4.getEvent("Swap")?.topicHash;
    if (!isV4 && log.topics[0] !== stock.getEvent("Swap")?.topicHash) return [];
    const pool = log.address;
    const swap = (isV4 ? v4 : stock).decodeEventLog("Swap", log.data, log.topics);
    const incoming = transfers.filter(t => t.to === pool);
    const outgoing = transfers.filter(t => t.from === pool);
    assert.equal(incoming.length, 1);
    assert.equal(outgoing.length, 1);
    const [cash, asset] = buy ? [incoming[0], outgoing[0]] : [outgoing[0], incoming[0]];
    assert.equal(cash.token, usdc);
    assert.notEqual(asset.token, usdc);
    const deltas = [bigintValue(swap.amount0), bigintValue(swap.amount1)];
    if (BigInt(usdc) > BigInt(asset.token)) deltas.reverse();
    const sign = isV4 === buy ? -1n : 1n;
    const poolQuote = sign * deltas[0];
    assert.equal(asset.value, -sign * deltas[1]);
    const adjustment = buy ? cash.value - poolQuote : poolQuote - cash.value;
    if (isV4) assert(adjustment >= 0n);
    else assert.equal(adjustment, 0n);
    return [{ pool, index: log.index, token: asset.token, amount: asset.value, poolQuote, adjustment, usdc: cash.value }];
  });
  assert(legs.length > 0, "Missing direct-pair Swap events");
  assert.equal(new Set(legs.map(leg => leg.pool)).size, legs.length);
  return { legs, total: legs.reduce((sum, leg) => sum + leg.usdc, 0n) };
}

const weth = "0x4200000000000000000000000000000000000006";
const claims = new Interface(["event Transfer(address caller,address indexed from,address indexed to,uint256 indexed id,uint256 amount)"]);
type EventLog = Pick<Log, "address" | "topics" | "data" | "index">;
type Execution = { vault: string; token: string; amount: bigint };

function swapEvent(log: EventLog) {
  const manager = log.topics[0] === v4.getEvent("Swap")?.topicHash;
  if (!manager && log.topics[0] !== stock.getEvent("Swap")?.topicHash) return [];
  const event = (manager ? v4 : stock).decodeEventLog("Swap", log.data, log.topics);
  const sign = manager ? -1n : 1n;
  return [{ index: log.index, pool: log.address, manager, poolId: manager ? log.topics[1] : log.address,
    sender: addressValue(event.sender), amount0: sign * bigintValue(event.amount0), amount1: sign * bigintValue(event.amount1) }];
}

// Each vault execution begins with a fresh pull from its owning vault. Refunds
// and netted V4 hops belong to that occurrence, even for a reused pool.
export function executionFlows(receipt: { logs: readonly EventLog[] }, usdc: string, executor: string,
  buy: boolean, order: readonly Execution[]) {
  const { logs } = receipt;
  assert(logs.every((log, i) => !i || logs[i - 1].index < log.index));
  const transfers = logs.filter(log => log.topics[0] === erc20.getEvent("Transfer")?.topicHash)
    .map(log => ({ index: log.index, token: log.address, ...transferArgs(erc20, log) }));
  const owners = new Set(order.map(item => item.vault));
  const pulls = transfers.filter(t => owners.has(t.from) && t.to === executor);
  assert.equal(pulls.length, order.length);
  const swaps = logs.flatMap(swapEvent);
  assert(swaps.every(s => pulls.length && s.index > pulls[0].index));
  const legs = order.map(({ vault, token, amount }, i) => {
    const pull = pulls[i];
    const end = pulls[i + 1]?.index ?? Infinity;
    const within = (log: { index: number }) => log.index > pull.index && log.index < end;
    const hops = swaps.filter(within);
    assert(hops.length > 0);
    const last = hops[hops.length - 1];
    const route = hops.filter(h => h.sender === last.sender);
    assert(route.length === 1 || route.length === 2);
    const input = buy ? usdc : token, output = buy ? token : usdc;
    assert.equal(pull.from, vault);
    assert.equal(pull.token, input);
    const txs = transfers.filter(within);
    const refunds = txs.filter(t => t.from === executor && t.to === vault);
    assert(refunds.length <= 1 && refunds.every(t => buy && t.token === usdc));
    const refund = refunds[0]?.value ?? 0n;
    const spent = pull.value - refund;
    const delivery = txs.filter(t => t.token === output && t.to === vault && route.some(h => h.pool === t.from));
    assert.equal(delivery.length, 1);
    const received = delivery[0].value;
    assert.equal(buy ? received : spent, amount);
    assert(spent > 0n && received > 0n);
    const manager = last.manager;
    const path = route.length === 1 ? [input, output] : [input, weth, output];
    // V4 exact-output swaps execute backwards. V3 callback logs unwind
    // in payment order. Auxiliary hook swaps have a separate sender.
    const pathOrder = manager && buy ? [...route].reverse() : route;
    const residual = path.map((_, j) => j === 0 ? spent : j === path.length - 1 ? -received : 0n);
    for (const [j, hop] of pathOrder.entries()) {
      assert.equal(hop.manager, manager);
      const [paid, got] = BigInt(path[j]) < BigInt(path[j + 1])
        ? [hop.amount0, -hop.amount1] : [hop.amount1, -hop.amount0];
      assert(paid > 0n && got > 0n);
      residual[j] -= paid;
      residual[j + 1] += got;
      if (!manager) {
        assert.equal(txs.filter(t => t.to === hop.pool && t.token === path[j] && t.value === paid).length, 1);
        assert.equal(txs.filter(t => t.from === hop.pool && t.token === path[j + 1] && t.value === got).length, 1);
      }
    }
    if (manager) {
      assert(hops.every(h => h.pool === last.pool && h.manager));
      assert.equal(txs.filter(t => t.to === last.pool && t.from === executor && t.token === input && t.value === spent).length, 1);
    } else assert.equal(hops.length, route.length);
    const minted = logs.filter(log => within(log) && log.index > route[0].index && log.address === last.pool &&
      log.topics[0] === claims.getEvent("Transfer")?.topicHash && log.topics[1] === ZeroHash)
      .map(log => claims.decodeEventLog("Transfer", log.data, log.topics));
    const adjustments = path.map((currency, j) => {
      const units = minted.filter(m => bigintValue(m.id) === BigInt(currency)).reduce((n, m) => n + bigintValue(m.amount), 0n);
      assert.equal(residual[j], units, "Unexplained swap delta for " + currency);
      return { currency, units };
    });
    return { vault, token, amount, index: pull.index, hops, adjustments, refund, usdc: buy ? spent : received };
  });
  return { legs, total: legs.reduce((sum, leg) => sum + leg.usdc, 0n) };
}

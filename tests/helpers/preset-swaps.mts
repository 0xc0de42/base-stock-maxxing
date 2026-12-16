import assert from "node:assert/strict";
import { Interface, type Log } from "ethers";
import { transferArgs } from "./event-args.cts";
import { bigintValue } from "./assert-values.cts";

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

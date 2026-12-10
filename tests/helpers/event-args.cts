import assert from "node:assert/strict";
import { getAddress, type Interface, type Log } from "ethers";
export function transferArgs(
  abi: Interface,
  log: Pick<Log, "topics" | "data">,
) {
  const event = abi.parseLog(log);
  assert(event?.name === "Transfer", "Expected an ERC20 Transfer event");
  return {
    from: getAddress(event.args.from),
    to: getAddress(event.args.to),
    value: BigInt(event.args.value),
  };
}
export function swapArgs(abi: Interface, log: Pick<Log, "topics" | "data">) {
  const event = abi.parseLog(log);
  assert(event?.name === "Swap", "Expected a V4 Swap event");
  return {
    id: String(event.args.id),
    sender: getAddress(event.args.sender),
    amount0: BigInt(event.args.amount0),
    amount1: BigInt(event.args.amount1),
    sqrtPriceX96: BigInt(event.args.sqrtPriceX96),
    liquidity: BigInt(event.args.liquidity),
    tick: BigInt(event.args.tick),
    fee: BigInt(event.args.fee),
  };
}

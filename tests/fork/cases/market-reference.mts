import { stringValue } from "../../helpers/assert-values.cts";
import assert from "node:assert/strict";
import {
  AbiCoder,
  Block,
  Contract,
  ContractRunner,
  Interface,
  JsonRpcProvider,
  ZeroAddress,
  getAddress,
  keccak256,
  toBeHex,
} from "ethers";
import { FixtureManifest } from "./config.mts";

const coder = AbiCoder.defaultAbiCoder();
const swap = new Interface([
  "event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)",
]);
export const erc20 = [
  "function balanceOf(address) view returns(uint256)",
  "function totalSupply() view returns(uint256)",
  "function symbol() view returns(string)",
  "function decimals() view returns(uint8)",
];
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function compactValue(value: number) {
  for (const [unit, suffix] of [
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ] as const) {
    if (value >= unit) return number.format(value / unit) + suffix;
  }
  return number.format(value);
}

function priceText(value: number) {
  if (value < 1e-6) return value.toPrecision(4);
  const maximumFractionDigits =
    value >= 1000 ? 2 : value >= 1 ? 4 : value >= 0.01 ? 5 : 8;
  const minimumFractionDigits = value >= 1 ? 2 : value >= 0.01 ? 4 : 6;
  return value.toLocaleString("en-US", {
    maximumFractionDigits,
    minimumFractionDigits,
  });
}

// Find the first block in (head - 24h, head], including deployment if it is newer.
async function windowStart(
  rpc: JsonRpcProvider,
  deployment: number,
  head: Block | null,
) {
  let first = deployment,
    last = head!.number;
  while (first < last) {
    const mid = Math.floor((first + last) / 2);
    if ((await rpc!.getBlock(mid))!.timestamp > head!.timestamp - 86400)
      last = mid;
    else first = mid + 1;
  }
  return first;
}

export async function marketReference(
  rpc: JsonRpcProvider,
  manifest: FixtureManifest,
  head: Block | null,
  shares: Contract,
  quote: Contract,
  account?: string,
) {
  const token = getAddress(stringValue(shares.target));
  const at = { blockTag: head!.number };
  const factory = new Contract(
    manifest.contracts.factory,
    ["function vaultOf(address) view returns(address)"],
    rpc,
  );
  const vault = await factory.vaultOf(token, at);
  assert.notEqual(
    vault,
    ZeroAddress,
    "The visible asset must be a registered portfolio",
  );
  const keyTypes = ["address", "address", "uint24", "int24", "address"];
  const key = await new Contract(
    vault,
    [`function pool() view returns(${keyTypes.join(",")})`],
    rpc,
  ).pool(at);
  assert.deepEqual(
    [key[0], key[1]].sort(),
    [token, getAddress(manifest.settlementToken)].sort(),
  );
  const poolId = keccak256(coder.encode(keyTypes, key));
  const manager = manifest.native.poolManager ?? manifest.native.manager;
  const stateSlot = keccak256(
    coder.encode(["bytes32", "uint256"], [poolId, 6]),
  );
  const liquiditySlot = toBeHex((BigInt(stateSlot) + 3n) % (1n << 256n), 32);
  const [
    slot0,
    liquidityWord,
    balance,
    supply,
    decimals,
    quoteDecimals,
    first,
  ] = await Promise.all([
    rpc!.getStorage(manager, stateSlot, head!.number),
    rpc!.getStorage(manager, liquiditySlot, head!.number),
    account ? shares.balanceOf(account, at) : undefined,
    shares.totalSupply(at),
    shares.decimals(at),
    quote.decimals(at),
    windowStart(rpc, manifest.deploymentBlock, head),
  ]);
  const sqrtPriceX96 = BigInt(slot0) & ((1n << 160n) - 1n);
  const liquidity = BigInt(liquidityWord) & ((1n << 128n) - 1n);
  assert(sqrtPriceX96 > 0n);
  const q192 = 1n << 192n,
    square = sqrtPriceX96 ** 2n;
  const token0 = key[0] === token;
  const numerator = token0 ? square : q192,
    denominator = token0 ? q192 : square;
  let turnover = 0n;
  const swaps = [];
  for (let from = first; from <= head!.number; from += 2000) {
    const logs = await rpc!.getLogs({
      address: manager,
      topics: [swap.getEvent("Swap")!.topicHash, poolId],
      fromBlock: from,
      toBlock: Math.min(from + 1999, head!.number),
    });
    for (const log of logs) {
      const args = swap.parseLog(log)!.args;
      assert.equal(log.address, getAddress(manager));
      assert.equal(args.id, poolId);
      const amount = token0 ? args.amount0 : args.amount1;
      swaps.push({
        hash: log.transactionHash,
        block: log.blockNumber,
        index: log.index,
        signedTokenRaw: amount,
      });
      turnover += amount < 0n ? -amount : amount;
    }
  }
  const value = (raw: bigint) =>
    Number(raw * numerator) / Number(denominator * 10n ** quoteDecimals);
  const spot = value(10n ** decimals),
    supplyValue = value(supply),
    volume = value(turnover);
  return {
    token,
    vault,
    manager,
    poolId,
    currency0: key[0],
    currency1: key[1],
    sqrtPriceX96,
    liquidity,
    decimals,
    quoteDecimals,
    balance,
    supply,
    turnover,
    firstBlock: first,
    cutoffTimestamp: head!.timestamp - 86400,
    swaps,
    spot,
    supplyValue,
    volume,
    expected: {
      Price: priceText(spot),
      "Supply value": compactValue(supplyValue),
      Volume: compactValue(volume),
    },
  };
}

import { present } from "../../../scripts/lib/values.cts";
import type { ForkContext } from "./fixture.mts";
import type { PoolKey } from "../../../frontend/src/fusion/live/types.ts";
import type { ContractTransactionResponse } from "ethers";
import assert from "node:assert/strict";
import {
  AbiCoder,
  Contract,
  Interface,
  MaxUint256,
  ZeroAddress,
  keccak256,
} from "ethers";
import guardArtifact from "../../../contracts/dist/V3TwapGuard.json" with { type: "json" };

const positionsAddress = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
const positionsAbi = [
  "function factory() view returns(address)",
  "function createAndInitializePoolIfNecessary(address,address,uint24,uint160) returns(address)",
  "function mint((address,address,uint24,int24,int24,uint256,uint256,uint256,uint256,address,uint256)) returns(uint256,uint128,uint256,uint256)",
  "function decreaseLiquidity((uint256,uint128,uint256,uint256,uint256)) returns(uint256,uint256)",
  "event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)",
];
const poolAbi = [
  "function slot0() view returns(uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function liquidity() view returns(uint128)",
  "function increaseObservationCardinalityNext(uint16)",
];
const erc20 = [
  "function approve(address,uint256) returns(bool)",
  "function balanceOf(address) view returns(uint256)",
];

/** Initialize the canonical V3 oracle for a fresh asset using a funded LP and the V4 mark in raw token units. */
export async function seedReference(
  qa: ForkContext,
  asset: string,
  key: PoolKey,
  {
    lpIndex = 2,
    quoteRaw = 2000000n,
    assetRaw,
    referenceSqrt,
  }: {
    lpIndex?: number;
    quoteRaw?: bigint;
    assetRaw?: bigint;
    referenceSqrt?: bigint;
  } = {},
) {
  const lp = await qa.signer(lpIndex);
  const positions = new Contract(positionsAddress, positionsAbi, lp);
  const guard = new Contract(
    qa.manifest.contracts.guard,
    guardArtifact.abi,
    qa.rpc,
  );
  const factory = new Contract(
    await guard.factory(),
    ["function getPool(address,address,uint24) view returns(address)"],
    qa.rpc,
  );
  assert.equal(await positions.factory(), factory.target);
  const quote = qa.manifest.settlementToken,
    fee = Number(await guard.fee());
  assert.equal(fee, 3000);
  assert.equal(
    await factory.getPool(asset, quote, fee),
    ZeroAddress,
    "This fixture needs a fresh reference pair",
  );
  const [t0, t1] =
    BigInt(asset) < BigInt(quote) ? [asset, quote] : [quote, asset];
  const poolId = qa.lib.poolIdOf(key);
  const manager = new Contract(
    qa.manifest.native.poolManager,
    ["function extsload(bytes32) view returns(bytes32)"],
    qa.rpc,
  );
  const slot = keccak256(
    AbiCoder.defaultAbiCoder().encode(["bytes32", "uint256"], [poolId, 6]),
  );
  const v4Sqrt = BigInt(await manager.extsload(slot)) & ((1n << 160n) - 1n);
  assert(v4Sqrt > 0n);
  const sqrt = referenceSqrt ?? v4Sqrt;
  async function mined(
    label: string,
    tx: Promise<ContractTransactionResponse>,
  ) {
    const receipt = await (await tx).wait();
    assert.equal(receipt!.status, 1);
    qa.result.transactions.push({
      action: label,
      hash: receipt!.hash,
      block: receipt!.blockNumber,
      status: receipt!.status,
    });
    return receipt;
  }
  await mined(
    "Initialize V3 reference",
    positions.createAndInitializePoolIfNecessary(t0, t1, fee, sqrt),
  );
  const pool = new Contract(
    await factory.getPool(asset, quote, fee),
    poolAbi,
    lp,
  );
  await mined(
    "Grow observation history",
    pool.increaseObservationCardinalityNext(4),
  );
  const heldAsset = new Contract(asset, erc20, lp),
    heldQuote = new Contract(quote, erc20, lp);
  const qty = assetRaw ?? (await heldAsset.balanceOf(lp.address));
  assert(
    qty > 0n &&
      qty <= (await heldAsset.balanceOf(lp.address)) &&
      quoteRaw <= (await heldQuote.balanceOf(lp.address)),
  );
  await mined(
    "Approve reference asset",
    heldAsset.approve(positionsAddress, qty),
  );
  await mined(
    "Approve reference quote",
    heldQuote.approve(positionsAddress, quoteRaw),
  );
  const tick = Number((await pool.slot0())[1]);
  const low = Math.floor(tick / 60) * 60 - 60;
  const [amount0, amount1] = t0 === asset ? [qty, quoteRaw] : [quoteRaw, qty];
  await qa.rpc.send("evm_increaseTime", [3]);
  const minted = await mined(
    "Provide in-range liquidity",
    positions.mint(
      [
        t0,
        t1,
        fee,
        low,
        low + 180,
        amount0,
        amount1,
        0,
        0,
        lp.address,
        MaxUint256,
      ],
      { gasLimit: 2000000 },
    ),
  );
  const event = new Interface(positionsAbi).getEvent("Transfer");
  const transfer = minted!.logs.find(
    (l: { address: string; topics: readonly string[] }) =>
      l.address === positionsAddress && l.topics[0] === event!.topicHash,
  );
  const nft = positions.interface.parseLog(present(transfer))!.args.tokenId;
  await qa.rpc.send("evm_increaseTime", [1801]);
  await mined(
    "Refresh mature observation",
    positions.decreaseLiquidity([nft, 1n, 0, 0, MaxUint256]),
  );
  const [high, maxInput] = await guard.bounds(asset, quote);
  assert(high > 0n && maxInput > 0n);
  return {
    asset,
    quote,
    pool: pool.target,
    poolId,
    v4Sqrt,
    referenceSqrt: sqrt,
    high,
    maxInput,
    liquidity: await pool.liquidity(),
    observationCardinality: Number((await pool.slot0())[3]),
  };
}

import type { ForkContext } from "./fixture.mts";
import type { AddressLike, BlockTag, Overrides } from "ethers";
import assert from "node:assert/strict";
import { Contract } from "ethers";
import clanker from "../../../frontend/src/fusion/live/server/clanker-planner-abis.json" with { type: "json" };

export async function tradingTerms(
  qa: Pick<ForkContext, "app" | "manifest" | "rpc">,
  token: string,
  poolId: string,
) {
  const { app, manifest } = qa;
  const hook = new Contract(manifest.native.hook, clanker.IClankerV5Hook, app);
  const pool = await hook.poolConfig(poolId);
  assert.equal(pool.token, token);
  assert.equal(
    pool.quoteToken.toLowerCase(),
    manifest.settlementToken.toLowerCase(),
  );
  return {
    address: hook.target,
    buyTaxRate: BigInt(pool.taxConfiguration.buyTaxRate),
    sellTaxRate: BigInt(pool.taxConfiguration.sellTaxRate),
    taxScale: 100000000n,
    ordinaryAfter: pool.antiSnipeEnabled
      ? BigInt(pool.launchTime) +
        BigInt(pool.antiSnipeConfiguration.windowSeconds)
      : 0n,
  };
}

export async function trackerFor(
  qa: Pick<ForkContext, "app" | "manifest" | "rpc">,
  token: string,
) {
  const { app } = qa;
  const shares = new Contract(
    token,
    ["function dividend() view returns(address)"],
    app,
  );
  const tracker = new Contract(
    await shares.dividend(),
    [
      "function rewardToken() view returns(address)",
      "function receiverOf(address) view returns(address)",
      "function minimumDividendHolding() view returns(uint256)",
      "function excludedFromDividends(address) view returns(bool)",
      "function withdrawableDividendOf(address) view returns(uint256)",
      "function withdrawDividendsFor(address,bool) returns(bool)",
    ],
    app,
  );
  return {
    tracker,
    rewardToken: await tracker.rewardToken(),
    minimum: await tracker.minimumDividendHolding(),
    excluded: (a: AddressLike, at: Overrides) =>
      tracker.excludedFromDividends(a, at),
    earned: (a: AddressLike, at: Overrides) =>
      tracker.withdrawableDividendOf(a, at),
  };
}

export async function ledgerFor(
  qa: Pick<ForkContext, "app" | "manifest" | "rpc">,
  vault: string,
  token: string,
) {
  const { manifest, app } = qa;
  const quote = manifest.settlementToken;
  const adapter = new Contract(
    manifest.contracts.adapter,
    [
      "function bindings(address) view returns(address vault,address quote,bytes32 poolId)",
    ],
    app,
  );
  const binding = await adapter.bindings(token);
  const escrow = new Contract(
    manifest.native.feeEscrow,
    clanker.IClankerFeeEscrow,
    app,
  );
  assert.equal(binding.vault, vault);
  assert.equal(binding.quote, quote);
  const pool = await new Contract(
    manifest.native.hook,
    clanker.IClankerV5Hook,
    app,
  ).poolConfig(binding.poolId);
  assert.equal(pool.creatorFeeRecipient, vault);
  assert(pool.taxConfiguration.dividendAllocationShare > 0n);
  return {
    poolId: binding.poolId,
    address: escrow.target,
    debt: (block: BlockTag) => escrow.owed(vault, quote, { blockTag: block }),
  };
}

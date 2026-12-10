import { decodedEvent } from "../../helpers/event-log.cts";
import type { ForkContext } from "./fixture.mts";
import type { AddressLike, BlockTag, Overrides } from "ethers";
import assert from "node:assert/strict";
import { AbiCoder, Contract, solidityPackedKeccak256 } from "ethers";
import clanker from "../../../frontend/src/fusion/live/server/clanker-planner-abis.json" with { type: "json" };
import factoryAbi from "../../../frontend/src/fusion/live/abis/FusionFactory.json" with { type: "json" };
import bankr from "../../../frontend/src/fusion/live/venues/bankr-published.json" with { type: "json" };

export async function tradingTerms(
  qa: Pick<ForkContext, "app" | "manifest" | "rpc">,
  token: string,
  poolId: string,
) {
  const { app, manifest } = qa;
  if (manifest.venue === "bankr") {
    // Fusion Bankr launches have immutable flat fees. Recover the rates from the
    // registered factory call, including the exact native options reviewed by the signer.
    const factory = new Contract(
      manifest.contracts.factory,
      factoryAbi,
      qa.rpc,
    );
    const logs = await factory.queryFilter(
      factory.filters.PortfolioLaunched(null, null, token),
      manifest.deploymentBlock,
      await qa.rpc.getBlockNumber(),
    );
    assert.equal(logs.length, 1);
    const event = logs[0];
    assert.equal(decodedEvent(event).args.poolId, poolId);
    const tx = await qa.rpc.getTransaction(event.transactionHash);
    const call = factory.interface.parseTransaction({ data: tx!.data });
    const type =
      "tuple(uint256,int24,uint256,uint24,uint24,uint16,uint16,uint256,bytes32,address,bytes32,tuple(bytes32,uint256,bytes),tuple(uint256,uint64,uint64,bytes))";
    const [options] = AbiCoder.defaultAbiCoder().decode(
      [type],
      call!.args[1].protocolData,
    );
    return {
      address: manifest.native.hook,
      buyTaxRate: BigInt(options[3]),
      sellTaxRate: BigInt(options[4]),
      taxScale: 1000000n,
      ordinaryAfter: 0n,
    };
  }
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
  const { manifest, app } = qa;
  if (manifest.venue === "bankr") {
    const shares = new Contract(
      token,
      ["function rewardHook() view returns(address)"],
      app,
    );
    const tracker = new Contract(await shares.rewardHook(), bankr.holder, app);
    assert.equal(await tracker.token(), token);
    assert.equal(await tracker.quote(), manifest.settlementToken);
    const native = new Contract(manifest.native.factory, bankr.factory, app);
    const deployer = new Contract(
      await native.holderRewardsDeployer(),
      bankr.deployer,
      app,
    );
    assert.equal(await deployer.distributorOfToken(token), tracker.target);
    return {
      tracker,
      rewardToken: await tracker.assetOf(1),
      minimum: 0n,
      excluded: (a: AddressLike, at: Overrides) =>
        tracker.rewardExcluded(a, at),
      earned: (a: AddressLike, at: Overrides) => tracker.earned(1, a, at),
    };
  }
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
  if (manifest.venue === "bankr") {
    const adapter = new Contract(
      manifest.contracts.adapter,
      [
        "function markets(address) view returns(address vault,address quote,bytes32 poolId)",
      ],
      app,
    );
    const binding = await adapter.markets(token);
    assert.equal(binding.vault, vault);
    assert.equal(binding.quote, quote);
    const ledger = new Contract(
      manifest.native.ledger,
      [
        "function balances(address,address) view returns(uint256)",
        "function claimable(bytes32,address) view returns(uint256 fees0,uint256 fees1)",
      ],
      app,
    );
    const buckets = ["creator", "decay"].map((name) =>
      solidityPackedKeccak256(["bytes32", "string"], [binding.poolId, name]),
    );
    return {
      poolId: binding.poolId,
      address: ledger.target,
      debt: async (block: BlockTag) => {
        const at = { blockTag: block };
        const [settled, ...unsettled] = await Promise.all([
          ledger.balances(vault, quote, at),
          ...buckets.map((id) => ledger.claimable(id, vault, at)),
        ]);
        return (
          settled +
          unsettled.reduce(
            (sum, amounts) =>
              sum + amounts[BigInt(quote) < BigInt(token) ? 0 : 1],
            0n,
          )
        );
      },
    };
  }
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

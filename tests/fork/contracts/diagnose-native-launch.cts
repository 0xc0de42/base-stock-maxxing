import { stringValue } from "../../helpers/assert-values.cts";
import { present } from "../../../scripts/lib/values.cts";
("use strict");
// Run against a fresh isolated Anvil at the configured Base block. First run deploy-local.cts
// --manifest FILE and fund account #2 via fund-local.cts with 10 TESTING from the holder
// 0x2497Aaaa2832B6E0adE9e09ec51911A4D955b33F and 10 USDC from
// 0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB. Pass FILE as the only argument.
import assert = require("node:assert/strict");
import fs = require("node:fs");
import { ethers } from "ethers";
import {
  connectFork,
  verifyFusion,
  verifyNative,
  fork,
} from "../../../scripts/contracts/base-fork.cts";
const {
  buildPlan,
  json,
} = require("../../../scripts/contracts/plan-clanker.cjs");
const abis = require("../../../frontend/src/fusion/live/server/clanker-planner-abis.json");
const ERC20 = [
  "function decimals() view returns(uint8)",
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
  "function factory() view returns(address)",
];
const asset = "0xf002d2E7b0b85b741F8beF97844e9Af019f6CccC";
const share = ethers.parseEther("1");

async function main() {
  const url = new URL(present(process.env.LOCAL_BASE_RPC_URL));
  assert.ok(url.port && url.port !== "8545", "Use an isolated Anvil port");
  const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const provider = await connectFork();
  try {
    const cap = await verifyNative(provider);
    await verifyFusion(provider, manifest, cap);
    const signer = await provider.getSigner(2);
    const creator = await signer.getAddress();
    const read = (
      address: string | ethers.Addressable,
      abi: ethers.Interface | ethers.InterfaceAbi,
    ) => new ethers.Contract(address, abi, provider);
    const native = read(fork.native.factory, abis.IClankerV5Factory);
    const hook = read(fork.native.hook, abis.IClankerV5Hook);
    const backing = read(asset, ERC20);
    const quote = read(fork.settlementToken, ERC20);
    assert.equal(await native.isLaunchToken(asset), true);
    assert.equal(await backing.factory(), native.target);
    assert.equal(await backing.decimals(), 18n);
    const assetPool = (await native.creatorRights(asset)).poolId;
    const state = await hook.poolConfig(assetPool);
    assert.ok(
      state.initialized &&
        state.token === asset &&
        state.quoteToken === quote.target,
    );
    const [currency0, currency1] = [asset, quote.target].sort((a, b) =>
      BigInt(stringValue(a)) < BigInt(stringValue(b)) ? -1 : 1,
    );
    const pool = {
      currency0,
      currency1,
      fee: 0,
      tickSpacing: await native.tickSpacing(),
      hooks: hook.target,
    };
    assert.equal(
      ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ["address", "address", "uint24", "int24", "address"],
          Object.values(pool),
        ),
      ),
      assetPool,
    );
    const config: {
      creator: string;
      name: string;
      symbol: string;
      seedShares: bigint;
      minCreatorShares: bigint;
      quoteBudget: bigint;
      options: { buyTaxRate: number; sellTaxRate: number };
      basket: {
        assets: string[];
        amounts: bigint[];
        routes: {
          currency0: string | ethers.Addressable;
          currency1: string | ethers.Addressable;
          fee: number;
          tickSpacing: unknown;
          hooks: string | ethers.Addressable;
        }[][];
      };
      mode: string;
      revenue: {
        denominator: number;
        accumulation: number;
        retirement: number;
        minStrategyQuote: number;
      };
      salt?: unknown;
      simulate?: boolean;
    } = {
      creator,
      name: "Local V5 Diagnostic",
      symbol: "LV5D",
      seedShares: cap - share,
      minCreatorShares: share,
      quoteBudget: 10000000n,
      options: { buyTaxRate: 2000000, sellTaxRate: 2000000 },
      basket: { assets: [asset], amounts: [10n * share], routes: [[pool]] },
      mode: "inKind",
      revenue: {
        denominator: 10000,
        accumulation: 0,
        retirement: 0,
        minStrategyQuote: 0,
      },
    };
    const plan = () =>
      buildPlan({
        config,
        manifest,
        provider,
        artifactLoader: (name: string | number) => ({ abi: abis[name] }),
      });
    const draft = await plan();
    assert.deepEqual(
      draft.blockers.filter(
        (b: { code: string }) =>
          !["NOT_BASE", "TOKEN_ALLOWANCE", "LAUNCH_NOT_SIMULATED"].includes(
            b.code,
          ),
      ),
      [],
    );
    const approvals = [];
    for (const {
      token,
      spender,
      amount,
      currentAllowance,
    } of draft.requiredApprovals) {
      if (currentAllowance === amount) continue;
      const receipt = await (
        await read(token, ERC20).connect(signer).getFunction("approve")(
          spender,
          amount,
        )
      ).wait();
      assert.equal(receipt.status, 1);
      assert.equal(
        await read(token, ERC20).allowance(creator, spender),
        amount,
      );
      approvals.push({
        token,
        spender,
        amount,
        hash: receipt.hash,
        block: receipt.blockNumber,
      });
    }
    config.salt = draft.launchConfig.salt;
    config.simulate = true;
    const refreshed = await plan();
    console.log(
      json({
        creator,
        asset,
        assetPool,
        approvals,
        salt: config.salt,
        snapshot: refreshed.snapshot,
        predicted: refreshed.prediction,
        simulation: refreshed.simulation,
        blockers: refreshed.blockers,
      }),
    );
    assert.deepEqual(
      refreshed.blockers.map((b: { code: string }) => b.code),
      ["NOT_BASE"],
    );
    assert.ok(refreshed.simulation.passed);
    const tx = refreshed.unsignedTransaction;
    const before = await quote.balanceOf(creator);
    const gas = await signer.estimateGas(tx);
    const receipt = await (
      await signer.sendTransaction({ ...tx, gasLimit: gas + gas / 5n })
    ).wait();
    console.log(
      json({
        launchReceipt: receipt!.hash,
        block: receipt!.blockNumber,
        blockHash: receipt!.blockHash,
      }),
    );
    assert.equal(receipt!.status, 1);
    const { token, vault, poolId } = refreshed.prediction;
    const factory = read(manifest.contracts.factory, abis.FusionFactory);
    const v = read(
      vault,
      require("../../../contracts/dist/FusionVault.json").abi,
    );
    const inventory = read(
      manifest.contracts.inventory,
      require("../../../contracts/dist/FusionInventory.json").abi,
    );
    const manager = read(fork.native.poolManager, [
      "function balanceOf(address,uint256) view returns(uint256)",
    ]);
    const event = receipt!.logs
      .filter((l) => l.address === factory.target)
      .map((l) => factory.interface.parseLog(l))
      .find((l) => l?.name === "PortfolioLaunched")!.args;
    assert.equal(event.creator, creator);
    assert.equal(event.token, token);
    assert.equal(event.vault, vault);
    assert.equal(event.poolId, poolId);
    assert.equal(await factory.isVault(vault), true);
    assert.equal(await factory.vaultOf(token), vault);
    assert.equal(await v.token(), token);
    assert.equal(await v.outstandingSupply(), config.seedShares);
    assert.equal(await v.inventory(), share);
    assert.equal(await inventory.balanceOf(token, vault), share);
    assert.equal(
      await manager.getFunction("balanceOf(address,uint256)")(
        inventory.target,
        BigInt(token),
      ),
      share,
    );
    assert.equal(await backing.balanceOf(vault), config.basket.amounts[0]);
    assert.equal(await v.collateralBalance(asset), config.basket.amounts[0]);
    assert.equal(
      await read(token, ERC20).balanceOf(creator),
      event.creatorShares,
    );
    assert.ok(event.creatorShares >= config.minCreatorShares);
    assert.equal(await native.isLaunchToken(token), true);
    assert.equal((await native.creatorRights(token)).poolId, poolId);
    const registeredPool = await hook.poolConfig(poolId);
    assert.ok(
      registeredPool.initialized &&
        registeredPool.token === token &&
        registeredPool.quoteToken === quote.target,
    );
    console.log(
      json({
        verified: true,
        token,
        vault,
        poolId,
        nativeFeeWei: tx.value,
        gasUsed: receipt!.gasUsed,
        quoteSpent: before - (await quote.balanceOf(creator)),
        collateral: config.basket.amounts[0],
        outstanding: config.seedShares,
        inventory: share,
        creatorShares: event.creatorShares,
      }),
    );
  } finally {
    provider.destroy();
  }
}

main().catch((error) => {
  console.error(error.shortMessage || error.message);
  process.exitCode = 1;
});

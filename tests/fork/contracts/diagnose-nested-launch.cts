import { stringValue } from "../../helpers/assert-values.cts";
import { present } from "../../../scripts/lib/values.cts";
("use strict");
// Start a new Anvil for each run (see contracts/validation/nested-launch.md).
import assert = require("node:assert/strict");
import fs = require("node:fs");
import { ethers } from "ethers";
import {
  fork,
  verifyNative,
  verifyFusion,
} from "../../../scripts/contracts/base-fork.cts";
const {
  buildPlan,
  json,
} = require("../../../scripts/contracts/plan-clanker.cjs");
const abis = require("../../../frontend/src/fusion/live/server/clanker-planner-abis.json");
const source = "http://127.0.0.1:18547";
const sourceBlock = 68001385;
const sourceHash =
  "0xc53fb97842318d587407e399186053c9d3ba11489b98ba5af81f1149d1862060";
const child = "0xE0974D1a108128ad467c58327972FF44Bd3CcCcc";
const underlying = "0xf002d2E7b0b85b741F8beF97844e9Af019f6CccC";
const unit = 10n ** 18n;
const erc20 = [
  "function balanceOf(address) view returns(uint256)",
  "function decimals() view returns(uint8)",
  "function approve(address,uint256) returns(bool)",
  "function transfer(address,uint256) returns(bool)",
];

async function main() {
  const url = new URL(present(process.env.LOCAL_BASE_RPC_URL));
  assert.match(url.href, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.notEqual(url.origin, source);
  const p = new ethers.JsonRpcProvider(url.href, undefined, {
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
  try {
    const node = await p.send("anvil_nodeInfo", []);
    assert.equal(node.forkConfig.forkUrl, source);
    assert.equal(node.forkConfig.forkBlockNumber, sourceBlock);
    assert.equal((await p.getNetwork()).chainId, 31337n);
    assert.equal((await p.getBlock("latest"))!.hash, sourceHash);
    const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const cap = await verifyNative(p);
    await verifyFusion(p, manifest, cap);
    const signer = await p.getSigner(2);
    const creator = await signer.getAddress();
    const at = (
      addr: string | ethers.Addressable,
      abi: ethers.Interface | ethers.InterfaceAbi,
    ) => new ethers.Contract(addr, abi, signer);
    const factory = at(manifest.contracts.factory, abis.FusionFactory);
    const inventory = at(
      manifest.contracts.inventory,
      require("../../../contracts/dist/FusionInventory.json").abi,
    );
    const manager = at(fork.native.poolManager, [
      "function balanceOf(address,uint256) view returns(uint256)",
    ]);
    const vault = (addr: string | ethers.Addressable) =>
      at(addr, require("../../../contracts/dist/FusionVault.json").abi);
    const token = (addr: string) => at(addr, erc20);
    const native = at(fork.native.factory, abis.IClankerV5Factory);
    const hook = at(fork.native.hook, abis.IClankerV5Hook);
    const a = vault(await factory.vaultOf(child));
    assert.equal(await factory.isVault(a.target), true);
    assert.equal(await a.factory(), factory.target);
    assert.equal(await a.token(), child);
    assert.deepEqual(Array.from(await a.constituents()), [underlying]);
    const childToken = at(child, [
      ...erc20,
      "function factory() view returns(address)",
      "function dividend() view returns(address)",
    ]);
    assert.equal(await childToken.factory(), native.target);
    assert.equal(await childToken.decimals(), 18n);
    assert.equal(await native.isLaunchToken(child), true);
    const pool = (await a.pool()).toObject();
    const poolId = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["address", "address", "uint24", "int24", "address"],
        [
          pool.currency0,
          pool.currency1,
          pool.fee,
          pool.tickSpacing,
          pool.hooks,
        ],
      ),
    );
    assert.equal((await native.creatorRights(child)).poolId, poolId);
    const state = await hook.poolConfig(poolId);
    assert.ok(
      state.initialized &&
        state.token === child &&
        state.quoteToken === fork.settlementToken,
    );
    assert.equal(await childToken.dividend(), state.dividend);
    async function balances(v: ethers.Contract, shares: string, asset: string) {
      const outstanding = await v.outstandingSupply();
      const reserve = await v.inventory();
      const collateral = await v.collateralBalance(asset);
      assert.equal(await token(asset).balanceOf(v.target), collateral);
      assert.equal(outstanding + reserve, cap);
      assert.equal(await inventory.balanceOf(shares, v.target), reserve);
      assert.equal(
        await manager.getFunction("balanceOf(address,uint256)")(
          inventory.target,
          BigInt(shares),
        ),
        reserve,
      );
      return { outstanding, reserve, collateral };
    }
    const beforeA = await balances(a, child, underlying);
    const walletA = () => childToken.balanceOf(creator);
    const openingA = await walletA();
    const receipts: Record<
      string,
      { hash: string; block: number; blockHash: string }
    > = {};
    async function mine(
      label: string,
      pending: Promise<ethers.TransactionResponse>,
    ) {
      const receipt = present(await (await pending).wait());
      assert.equal(receipt.status, 1);
      receipts[label] = {
        hash: receipt.hash,
        block: receipt.blockNumber,
        blockHash: receipt.blockHash,
      };
      return receipt;
    }
    const quote = token(fork.settlementToken);
    const donor = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB";
    const budget = 10000000n;
    await p.send("anvil_setBalance", [donor, ethers.toQuantity(unit)]);
    await p.send("anvil_impersonateAccount", [donor]);
    try {
      await mine(
        "fundQuote",
        quote
          .connect(new ethers.JsonRpcSigner(p, donor))
          .getFunction("transfer")(creator, budget),
      );
    } finally {
      await p.send("anvil_stopImpersonatingAccount", [donor]);
    }
    const seed = cap - unit;
    const backing = 1000000n * unit;
    const config: {
      creator: string;
      name: string;
      symbol: string;
      seedShares: bigint;
      minCreatorShares: bigint;
      quoteBudget: bigint;
      options: { buyTaxRate: number; sellTaxRate: number };
      basket: { assets: string[]; amounts: bigint[]; routes: unknown[][] };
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
      name: "Nested Fusion Diagnostic",
      symbol: "NEST",
      seedShares: seed,
      minCreatorShares: unit,
      quoteBudget: budget,
      options: { buyTaxRate: 2000000, sellTaxRate: 2000000 },
      basket: { assets: [child], amounts: [backing], routes: [[pool]] },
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
        provider: p,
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
    for (const { token: asset, spender, amount } of draft.requiredApprovals)
      await mine(
        "approveLaunch-" + asset,
        token(asset).approve(spender, amount),
      );
    config.salt = draft.launchConfig.salt;
    config.simulate = true;
    const ready = await plan();
    assert.deepEqual(
      ready.blockers.map((b: { code: string }) => b.code),
      ["NOT_BASE"],
    );
    assert.ok(ready.simulation.passed);
    const tx = ready.unsignedTransaction;
    const gas = await signer.estimateGas(tx);
    const launch = await mine(
      "launchB",
      signer.sendTransaction({ ...tx, gasLimit: gas + gas / 5n }),
    );
    const event = launch.logs
      .filter(
        (l: { address: string | ethers.Addressable }) =>
          l.address === factory.target,
      )
      .map((l: { topics: ReadonlyArray<string>; data: string }) =>
        factory.interface.parseLog(l),
      )
      .find((l) => l?.name === "PortfolioLaunched")!.args;
    const b = vault(event.vault);
    const bToken = token(event.token);
    assert.equal(event.vault, ready.prediction.vault);
    assert.equal(event.token, ready.prediction.token);
    assert.equal(await factory.vaultOf(event.token), b.target);
    assert.equal(await factory.isVault(b.target), true);
    assert.equal(await b.token(), event.token);
    assert.deepEqual(Array.from(await b.constituents()), [child]);
    const launched = await balances(b, event.token, child);
    assert.deepEqual(launched, {
      outstanding: seed,
      reserve: unit,
      collateral: backing,
    });
    assert.equal(await walletA(), openingA - backing);
    assert.deepEqual(await balances(a, child, underlying), beforeA);
    assert.equal(await bToken.balanceOf(creator), event.creatorShares);
    const deadline = (await p.getBlock("latest"))!.timestamp + 3600;
    const cost = (backing * unit + seed - 1n) / seed;
    assert.equal((await b.previewDeposit(unit))[0], cost);
    await mine("approveDeposit", childToken.approve(b.target, cost));
    await mine("issueB", b.depositInKind(unit, [cost], 0, deadline));
    const issued = await balances(b, event.token, child);
    assert.deepEqual(issued, {
      outstanding: cap,
      reserve: 0n,
      collateral: backing + cost,
    });
    assert.equal(await walletA(), openingA - backing - cost);
    assert.equal(await bToken.balanceOf(creator), event.creatorShares + unit);
    const redeem = event.creatorShares;
    const returned = (issued.collateral * redeem) / cap;
    assert.ok(returned > 0n);
    assert.equal((await b.previewRedeem(redeem))[0], returned);
    const walletUnderlying = await token(underlying).balanceOf(creator);
    await mine("approveRedeem", bToken.approve(b.target, redeem));
    await mine("redeemB", b.redeemInKind(redeem, [returned], 0, deadline));
    const redeemed = await balances(b, event.token, child);
    assert.deepEqual(redeemed, {
      outstanding: cap - redeem,
      reserve: redeem,
      collateral: issued.collateral - returned,
    });
    assert.equal(await walletA(), openingA - backing - cost + returned);
    assert.equal(await bToken.balanceOf(creator), unit);
    assert.equal(await token(underlying).balanceOf(creator), walletUnderlying);
    assert.deepEqual(await balances(a, child, underlying), beforeA);
    console.log(
      json({
        sourceBlock,
        sourceHash,
        creator,
        child,
        childVault: a.target,
        childPool: poolId,
        childDividend: state.dividend,
        parent: event.token,
        parentVault: b.target,
        salt: config.salt,
        underlying,
        beforeA,
        openingA,
        launched,
        issued,
        redeemed,
        issuedShares: unit,
        depositCost: cost,
        redeemedShares: redeem,
        returnedChildShares: returned,
        closingA: await walletA(),
        receipts,
      }),
    );
  } finally {
    p.destroy();
  }
}
main().catch((err) => {
  console.error(err.shortMessage || err.message);
  process.exitCode = 1;
});

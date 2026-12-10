import type { ActionRequest } from "../../../frontend/src/fusion/live/types.ts";
import { present } from "../../../scripts/lib/values.cts";
import { recordValue, addressValue } from "../../helpers/assert-values.cts";
import assert from "node:assert/strict";
import { Addressable, Contract, Interface, parseUnits } from "ethers";
import { forkCase } from "./fixture.mts";
import { launchFixture } from "./launch.mts";
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import factoryAbi from "../../../frontend/src/fusion/live/abis/FusionFactory.json" with { type: "json" };

const NOICE = "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69";
const TEST = "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC";
const WETH = "0x4200000000000000000000000000000000000006";
const ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
const erc20 = [
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
];

await forkCase(
  "typed-routing",
  "Launch a mixed canonical V3 NOICE/WETH and V4 TEST basket, then mint and redeem using stored routes.",
  "Exact collateral, bounded USDC, receipt recovery, cleared internal allowances, and atomic rollback on failed bounds.",
  async (qa) => {
    assert.equal(qa.manifest.executionVersion, 2);
    const creator = await qa.signer(2),
      trader = await qa.signer(3);
    const usdc = new Contract(qa.manifest.settlementToken, erc20, qa.rpc);
    const factory = new Contract(
      qa.manifest.contracts.factory,
      factoryAbi,
      creator,
    );
    const initialUsdc = await usdc.balanceOf(creator.address);
    const defaults = qa.lib.demoPortfolio(
      0,
      2,
      "ipfs://local-integration-fixture/{symbol}",
    );
    const backend = qa.backend(2);
    let review = await qa.lib.prepareOriginalLaunch(
      backend,
      addressValue(creator.address),
      {
        ...defaults.form,
        name: "Mixed NOICE Portfolio",
        symbol: "MXNOICE",
        seed: "999000000",
        nav: "0.00000001",
        picks: [
          { asset: NOICE, weight: "50" },
          { asset: TEST, weight: "50" },
        ],
      },
      defaults.funding,
    );
    const progress = (e: unknown) => {
      if (recordValue(e).hash) qa.result.transactions.push(e);
    };
    if (review.plan.simulation === "needs-approval")
      review = await qa.lib.reprepareApprovedLaunch(backend, review, progress);
    assert.equal(
      review.plan.simulation,
      "passed",
      JSON.stringify(review.plan.blockers),
    );
    const factoryInterface = new Interface(factoryAbi);
    const args = factoryInterface.decodeFunctionData(
      "createVaultWithRoutes",
      review.plan.transaction.data,
    );
    const insufficient =
      review.draft.quoteBudget + (review.basketCap * 3n) / 4n;
    const badData = factoryInterface.encodeFunctionData(
      "createVaultWithRoutes",
      [args[0], args[1], args[2], insufficient],
    );
    let failedLaunch;
    try {
      const tx = await creator.sendTransaction({
        ...review.plan.transaction,
        data: badData,
        gasLimit: 10000000,
      });
      await tx.wait();
      assert.fail("Insufficient basket cap unexpectedly succeeded");
    } catch (e) {
      failedLaunch = recordValue(e).receipt;
      assert.equal(
        recordValue(failedLaunch).status,
        0,
        "Expected a mined reverted launch",
      );
    }
    assert.equal(await usdc.balanceOf(creator.address), initialUsdc);
    assert.equal(
      await qa.rpc.getCode(review.plan.nativePlan!.predictedVault),
      "0x",
    );
    assert.equal(
      await factory.isVault(review.plan.nativePlan!.predictedVault),
      false,
    );
    for (const address of [qa.manifest.settlementToken, NOICE, TEST, WETH]) {
      const token = new Contract(address, erc20, qa.rpc);
      for (const holder of [
        factory.target,
        qa.manifest.contracts.executor,
        review.plan.nativePlan!.predictedVault,
      ])
        assert.equal(await token.balanceOf(holder), 0n);
      assert.equal(
        await token.allowance(factory.target, qa.manifest.contracts.executor),
        0n,
      );
      assert.equal(
        await token.allowance(qa.manifest.contracts.executor, ROUTER),
        0n,
      );
    }
    const launch = await backend.executeLaunch(review.plan, progress);
    await qa.lib.verifyOriginalLaunch(backend, review.plan, launch);
    const receipt = await qa.rpc.getTransactionReceipt(launch.hash);
    await qa.lib.recoverLaunchReceipt(
      backend,
      present(receipt),
      creator.address,
    );
    const vault = new Contract(present(launch.createdVault), vaultAbi, qa.rpc);
    const assets = review.draft.basket.assets;
    const tokens = assets.map(
      (a: string | Addressable) => new Contract(a, erc20, qa.rpc),
    );
    const share = new Contract(present(launch.createdToken), erc20, qa.rpc);
    const routes = await Promise.all(
      assets.map((a) => vault.executionRoute(a)),
    );
    assert.equal(
      Number(
        routes[
          assets.findIndex(
            (a: string) => a.toLowerCase() === NOICE.toLowerCase(),
          )
        ].protocol,
      ),
      1,
    );
    assert.equal(
      Number(
        routes[
          assets.findIndex(
            (a: string) => a.toLowerCase() === TEST.toLowerCase(),
          )
        ].protocol,
      ),
      0,
    );
    const v3 = routes.find((r) => Number(r.protocol) === 1);
    assert.deepEqual(
      v3.tokens.map((a: string) => a.toLowerCase()),
      [qa.manifest.settlementToken, WETH, NOICE].map((a) => a.toLowerCase()),
    );
    assert.equal(
      initialUsdc - (await usdc.balanceOf(creator.address)) <=
        review.draft.maxQuote!,
      true,
    );
    assert.deepEqual(
      await Promise.all(tokens.map((t) => t.balanceOf(vault.target))),
      review.draft.basket.amounts,
    );
    const market = await backend.loadMarket(
      addressValue(vault.target),
      addressValue(creator.address),
    );
    assert.equal(market.executionRoutes![NOICE.toLowerCase()].kind, "v3");
    assert.equal(market.executionRoutes![TEST.toLowerCase()].kind, "v4");
    async function clean() {
      for (const t of [usdc, ...tokens, new Contract(WETH, erc20, qa.rpc)]) {
        assert.equal(await t.balanceOf(qa.manifest.contracts.executor), 0n);
        assert.equal(await t.balanceOf(factory.target), 0n);
        assert.equal(
          await t.allowance(qa.manifest.contracts.executor, ROUTER),
          0n,
        );
        assert.equal(
          await t.allowance(vault.target, qa.manifest.contracts.executor),
          0n,
        );
        assert.equal(
          await t.allowance(factory.target, qa.manifest.contracts.executor),
          0n,
        );
      }
    }
    await clean();
    let activeSigner = 3;
    const traderBackend = new qa.lib.LiveBackend(
      qa.manifest,
      qa.rpc,
      () => qa.signer(activeSigner),
      backend.venue,
      qa.deployments,
    );
    async function prepare(request: ActionRequest) {
      let p = await traderBackend.prepareAction(
        addressValue(trader.address),
        request,
      );
      if (p.simulation === "needs-approval") {
        await traderBackend.approve(p, progress);
        p = await traderBackend.prepareAction(
          addressValue(trader.address),
          request,
        );
      }
      assert.equal(p.simulation, "passed", JSON.stringify(p.blockers));
      return p;
    }
    const quantity = parseUnits("100000", 18);
    const before = {
      usdc: await usdc.balanceOf(trader.address),
      shares: await share.balanceOf(trader.address),
      collateral: await Promise.all(
        tokens.map((t) => t.balanceOf(vault.target)),
      ),
    };
    const mint = await prepare({
      kind: "depositQuote",
      vault: addressValue(vault.target),
      shares: quantity,
      maxQuote: 1000000n,
    });
    activeSigner = 2;
    await assert.rejects(
      () => traderBackend.execute(mint),
      /Wallet account or chain changed/,
    );
    activeSigner = 3;
    const expected = [...(await vault.previewDeposit(quantity))];
    const deposit = await traderBackend.execute(mint, progress);
    assert.equal(
      (await share.balanceOf(trader.address)) - before.shares,
      quantity,
    );
    assert.deepEqual(
      await Promise.all(tokens.map((t) => t.balanceOf(vault.target))),
      before.collateral.map((v, i) => v + expected[i]),
    );
    const spent = before.usdc - (await usdc.balanceOf(trader.address));
    assert(spent > 0n && spent <= 1000000n);
    await clean();
    // Submit a deliberately impossible minimum to the local fork and verify all state rolls back.
    await prepare({
      kind: "redeemQuote",
      vault: addressValue(vault.target),
      shares: quantity,
      minQuote: 1n,
    });
    const beforeFailure = {
      usdc: await usdc.balanceOf(trader.address),
      shares: await share.balanceOf(trader.address),
      collateral: await Promise.all(
        tokens.map((t) => t.balanceOf(vault.target)),
      ),
    };
    const deadline = BigInt((await qa.rpc.getBlock("latest"))!.timestamp + 300);
    let failedReceipt;
    try {
      const tx = await vault.connect(trader).getFunction("redeemQuote")(
        quantity,
        parseUnits("1000000", 6),
        deadline,
        { gasLimit: 6000000 },
      );
      await tx.wait();
      assert.fail("Impossible minimum unexpectedly succeeded");
    } catch (e) {
      failedReceipt = recordValue(e).receipt;
      assert.equal(
        recordValue(failedReceipt).status,
        0,
        "Expected a mined reverted transaction",
      );
    }
    assert.deepEqual(
      {
        usdc: await usdc.balanceOf(trader.address),
        shares: await share.balanceOf(trader.address),
        collateral: await Promise.all(
          tokens.map((t) => t.balanceOf(vault.target)),
        ),
      },
      beforeFailure,
    );
    await clean();
    const redemption = await traderBackend.execute(
      await prepare({
        kind: "redeemQuote",
        vault: addressValue(vault.target),
        shares: quantity,
        minQuote: 1n,
      }),
      progress,
    );
    assert.equal(await share.balanceOf(trader.address), before.shares);
    const returned =
      (await usdc.balanceOf(trader.address)) - beforeFailure.usdc;
    assert(returned > 0n && returned <= spent);
    await clean();
    qa.result.actual = {
      vault: addressValue(vault.target),
      token: share.target,
      launch: launch.hash,
      deposit: deposit.hash,
      redemption: redemption.hash,
      revertedLaunchCap: recordValue(failedLaunch).hash,
      revertedMinimum: recordValue(failedReceipt).hash,
      spentUsdcRaw: spent,
      returnedUsdcRaw: returned,
      routeKinds: routes.map((r) => Number(r.protocol)),
      v3Tokens: [...v3.tokens],
      v3Fees: [...v3.fees],
      receiptRecovered: true,
      exactCollateral: true,
      cleanCustodyAndAllowances: true,
    };
    // A manifest without the new marker continues to construct the original V4 factory entrypoint.
    const legacyManifest = { ...qa.manifest };
    delete legacyManifest.executionVersion;
    const legacy = new qa.lib.LiveBackend(
      legacyManifest,
      qa.rpc,
      () => qa.signer(2),
      backend.venue,
    );
    const legacyLaunch = await launchFixture(
      { ...qa, backend: () => legacy },
      {
        form: {
          name: "Legacy V4 Compatibility",
          symbol: "LEGV4",
          picks: [{ asset: TEST, weight: "100" }],
        },
      },
    );
    const legacyTx = await qa.rpc.getTransaction(legacyLaunch.launch.hash);
    assert.equal(
      factoryInterface.parseTransaction({ data: legacyTx!.data })!.name,
      "createVaultWithQuote",
    );
    await qa.lib.recoverLaunchReceipt(
      legacy,
      present(await qa.rpc.getTransactionReceipt(legacyLaunch.launch.hash)),
      creator.address,
    );
    recordValue(recordValue(qa.result).actual).legacyV4 = {
      hash: legacyLaunch.launch.hash,
      vault: legacyLaunch.launch.createdVault,
      receiptRecovered: true,
    };
    recordValue(recordValue(qa.result).actual).walletAccountChangeBlocked =
      true;
  },
);

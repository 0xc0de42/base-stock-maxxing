import type { TransactionResponse, Interface } from "ethers";
import { blockRef } from "../../helpers/block-ref.cts";
import { present } from "../../../scripts/lib/values.cts";
import { recordValue, stringValue } from "../../helpers/assert-values.cts";
import { poolPurchase } from "./pool-purchase.mts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  Addressable,
  BlockTag,
  Contract,
  ZeroAddress,
  formatUnits,
  getAddress,
} from "ethers";
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import guardAbi from "../../../frontend/src/fusion/live/abis/V3TwapGuard.json" with { type: "json" };
import executorAbi from "../../../frontend/src/fusion/live/abis/V4Executor.json" with { type: "json" };
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { launchFixture, launchRewardFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";
import { seedReference } from "./reference.mts";

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

await forkCase(
  "S3",
  "Prepare accumulation with a missing reference, then retirement with a mature reference and an executable price above its cap.",
  "The two reviews show distinct rejections, issue zero signing requests and preserve the treasury cash, collateral and inventory of each vault.",
  async (qa) => {
    const { app, rpc, result, manifest } = qa;
    const {
      vault: childAddress,
      token,
      holder,
    } = await launchRewardFixture(qa);
    const { launch: parent } = await launchFixture(qa, {
      form: {
        name: "QA Guarded Accumulation",
        symbol: "QAS3P",
        picks: [{ asset: token, weight: "100" }],
        acc: "30",
        minStrategy: "0.000001",
      },
      funding: { mode: "inKind" },
    });
    const trader = await qa.signer(3),
      lp = await qa.signer(2);
    const backend = qa.backend(3);
    const childVault = new Contract(present(childAddress), vaultAbi, app);
    const parentVault = new Contract(
      present(parent.createdVault),
      vaultAbi,
      app,
    );
    const guard = new Contract(manifest.contracts.guard, guardAbi, app);
    const executor = new Contract(
      manifest.contracts.executor,
      executorAbi,
      app,
    );
    const quote = new Contract(
      manifest.settlementToken,
      [...erc20, "function approve(address,uint256) returns(bool)"],
      app,
    );
    const custody = new Contract(
      manifest.contracts.inventory,
      ["function balanceOf(address,address) view returns(uint256)"],
      app,
    );
    const market = await backend.loadMarket(present(childAddress), holder);
    const route = market.routes[token!.toLowerCase()];
    assert.deepEqual(route, [market.pool]);
    const requestedBudget = 5000n;
    Object.assign(result, {
      account: holder,
      chainId: manifest.chainId,
      retirementVault: childAddress,
      accumulationVault: parentVault.target,
      referenceAsset: token,
      settlement: quote.target,
      poolKey: market.pool,
    });
    await poolPurchase(
      backend,
      {
        account: holder,
        token: parent.createdToken,
        amountIn: 1000000n,
        slippageBps: 100,
      },
      (event: unknown) => {
        if (recordValue(event).hash) result.transactions.push(event);
      },
    );
    async function recordSetup(
      label: string,
      tx: Promise<TransactionResponse>,
    ) {
      const receipt = await (await tx).wait();
      assert.equal(receipt!.status, 1);
      result.transactions.push({
        action: label,
        hash: receipt!.hash,
        block: receipt!.blockNumber,
        status: receipt!.status,
      });
    }
    for (const vault of [childVault, parentVault]) {
      assert((await vault.unclaimedRevenue()) > 0n);
      await recordSetup(
        "Collect treasury revenue for " + vault.target,
        vault.connect(trader).getFunction("claimRevenue")(),
      );
    }
    const available = await childVault.retirementCash();
    const budget = available < requestedBudget ? available : requestedBudget;
    result.budget = budget;
    await recordSetup(
      "Fund independent executor quote allowance",
      quote.connect(lp).getFunction("approve")(executor.target, budget),
    );
    const factory = new Contract(
      await guard.factory(),
      ["function getPool(address,address,uint24) view returns(address)"],
      app,
    );
    assert.equal(
      getAddress(stringValue(factory.target)),
      getAddress(await guard.BASE_V3_FACTORY()),
    );
    const fee = await guard.fee();

    async function state(vault: Contract, block: BlockTag | undefined) {
      const at = { blockTag: block };
      const [
        assets,
        shareToken,
        accumulationCash,
        retirementCash,
        outstanding,
        inventory,
        lastAccumulation,
        lastRetirement,
        usdc,
        nonce,
      ] = await Promise.all([
        vault.constituents(at),
        vault.token(at),
        vault.accumulationCash(at),
        vault.retirementCash(at),
        vault.outstandingSupply(at),
        vault.inventory(at),
        vault.lastAccumulation(at),
        vault.lastRetirement(at),
        quote.balanceOf(vault.target, at),
        app.getTransactionCount(holder, block),
      ]);
      const collateral = await Promise.all(
        assets.map(async (asset: string | Addressable) => ({
          asset,
          recorded: await vault.collateralBalance(asset, at),
          balance: await new Contract(asset, erc20, app).balanceOf(
            vault.target,
            at,
          ),
        })),
      );
      const custodyCredit = await custody.balanceOf(
        shareToken,
        vault.target,
        at,
      );
      assert.equal(inventory, custodyCredit);
      return {
        accumulationCash,
        retirementCash,
        outstanding,
        inventory,
        custodyCredit,
        collateral,
        usdc,
        lastAccumulation,
        lastRetirement,
        nonce,
      };
    }

    async function checkError(
      call: Promise<unknown>,
      abi: Interface,
      name: string,
    ) {
      const selector = abi.getError(name)!.selector;
      await assert.rejects(
        call,
        (error) =>
          (error && typeof error === "object" && "code" in error
            ? error.code
            : undefined) === "CALL_EXCEPTION" &&
          recordValue(error).data === selector,
      );
      return { name, selector };
    }

    async function review(
      point: {
        id: string;
        block: number;
        blockHash: string | null;
        before: Awaited<ReturnType<typeof state>>;
        calldata?: string;
        browserMessage?: string;
        browserReview?: unknown;
        walletMethods?: string[];
        signingRequests?: string[];
        after?: Awaited<ReturnType<typeof state>>;
        browserText?: string;
      },
      vault: Contract,
      symbol: string,
      summary: string,
      label: RegExp,
      amount: string,
      rejection: RegExp,
      blockedPlan: boolean,
    ) {
      const tab = await qa.page();
      const wallet = await installWallet(tab, qa, 3, []);
      try {
        await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
        await tab
          .locator("#markets")
          .getByRole("button", { name: "Open " + symbol, exact: true })
          .click();
        await expect(
          tab.getByText(stringValue(vault.target), { exact: true }),
        ).toBeVisible();
        await expect(tab.locator("[data-live-block]")).toHaveAttribute(
          "data-live-block",
          String(point.block),
        );
        await tab
          .getByText("Basket, pool and revenue actions", { exact: true })
          .click();
        const heading = tab
          .locator("summary")
          .getByText(summary, { exact: true });
        await heading.click();
        const panel = tab
          .locator("summary")
          .filter({ hasText: summary })
          .locator("..");
        await panel.getByLabel(label).fill(amount);
        await panel
          .getByRole("button", { name: "Prepare review", exact: true })
          .click();
        const error = panel.getByText(rejection);
        await expect(error).toBeVisible({ timeout: 60000 });
        point.browserMessage = await error.innerText();
        const confirm = panel.getByRole("button", {
          name: "Confirm transaction",
          exact: true,
        });
        if (blockedPlan) {
          await expect(
            panel.getByText("blocked", { exact: true }),
          ).toBeVisible();
          await expect(confirm).toBeDisabled();
          const details = JSON.parse(
            present(await panel.locator("pre").textContent()),
          );
          assert.equal(getAddress(details.from), holder);
          assert.equal(getAddress(details.to), vault.target);
          assert.equal(details.data, point.calldata);
          assert.equal(details.chainId, manifest.chainId);
          assert.equal(BigInt(details.value), 0n);
          point.browserReview = details;
        } else await expect(confirm).toHaveCount(0);
        point.walletMethods = wallet.calls.map((c) => c.method);
        assert(point.walletMethods.includes("eth_accounts"));
        point.signingRequests = point.walletMethods.filter((method: string) =>
          /sign|sendTransaction|sendRawTransaction|sendCalls/i.test(method),
        );
        assert.deepEqual(point.signingRequests, []);
        await panel.screenshot({ path: path.join(qa.dir, point.id + ".png") });
        const head = await rpc.getBlock("latest");
        assert.equal(head!.hash, point.blockHash);
        point.after = await state(vault, head!.number);
        assert.deepEqual(point.after, point.before);
      } catch (error) {
        point.browserText = (
          await tab
            .locator("body")
            .innerText({ timeout: 5000 })
            .catch(() => "")
        ).slice(-6000);
        await tab
          .screenshot({ path: path.join(qa.dir, "failure.png"), timeout: 5000 })
          .catch(() => {});
        throw error;
      } finally {
        await tab.context().close();
      }
    }

    const start = await rpc.getBlock("latest");
    const pool = await factory.getPool(token, quote.target, fee, {
      blockTag: start!.number,
    });
    assert.equal(pool, ZeroAddress);
    const missing = (result.missing = {
      id: "missing-reference",
      block: start!.number,
      blockHash: start!.hash,
      timestamp: start!.timestamp,
      canonicalFactory: factory.target,
      fee,
      pool,
      before: await state(parentVault, start!.number),
    });
    const { accumulationCash, collateral, lastAccumulation } = missing.before;
    assert.equal(collateral.length, 1);
    assert.equal(collateral[0].asset, token);
    assert.equal(collateral[0].balance, collateral[0].recorded);
    assert(
      accumulationCash >=
        (await parentVault.revenueConfig()).minStrategyQuote &&
        BigInt(start!.timestamp) >= lastAccumulation + 1800n,
    );
    const states = await qa.lib.readV4SpotStates(
      app,
      manifest.native.poolManager,
      route,
      blockRef(start),
    );
    const v4 = states.get(qa.lib.poolIdOf(market.pool))!.sqrtPriceX96;
    const tokenIs0 = getAddress(market.pool.currency0) === token;
    const numerator = tokenIs0 ? v4 ** 2n : 1n << 192n,
      denominator = tokenIs0 ? 1n << 192n : v4 ** 2n;
    const scaleWad =
      (accumulationCash * denominator * 10n ** 18n) /
      (4n * numerator * collateral[0].recorded);
    assert(
      scaleWad > 0n && (collateral[0].recorded * scaleWad) / 10n ** 18n > 0n,
    );
    Object.assign(missing, {
      scaleWad,
      calldata: parentVault.interface.encodeFunctionData(
        "executeAccumulation",
        [scaleWad],
      ),
      guardError: await checkError(
        guard.bounds(token, quote.target, { blockTag: start!.number }),
        guard.interface,
        "PriceUnavailable",
      ),
      strategyError: await checkError(
        parentVault.executeAccumulation.staticCall(scaleWad, {
          from: holder,
          blockTag: start!.number,
        }),
        guard.interface,
        "PriceUnavailable",
      ),
    });
    await review(
      missing,
      parentVault,
      "QAS3P",
      "Accumulate basket assets",
      /Basket expansion factor/,
      formatUnits(scaleWad, 18),
      /No usable V3 reference price/,
      false,
    );

    // A stable V3 price of one quarter of the V4 mark makes the retirement output floor binding.
    const reference = (result.reference = await seedReference(
      qa,
      present(token),
      market.pool,
      { referenceSqrt: tokenIs0 ? v4 / 2n : v4 * 2n },
    ));
    const end = await rpc.getBlock("latest"),
      at = { blockTag: end!.number };
    assert.equal(reference.v4Sqrt, v4);
    assert(reference.observationCardinality >= 2 && reference.liquidity > 0n);
    assert.equal(
      await factory.getPool(token, quote.target, fee, at),
      reference.pool,
    );
    const [high, maxInput] = await guard.bounds(token, quote.target, at);
    assert.equal(high, reference.high);
    assert.equal(maxInput, reference.maxInput);
    const outside = (result.outside = {
      id: "price-outside-cap",
      block: end!.number,
      blockHash: end!.hash,
      timestamp: end!.timestamp,
      before: await state(childVault, end!.number),
      high,
      maxInput,
      calldata: childVault.interface.encodeFunctionData("executeRetirement", [
        budget,
      ]),
    });
    const buyFeeBps = await childVault.buyFeeBps(at);
    const minimumShares = ceilDiv(
      ceilDiv(budget * 10n ** 36n, high) * (10000n - buyFeeBps),
      10000n,
    );
    assert(
      budget >= (await childVault.revenueConfig(at)).minStrategyQuote &&
        budget <= outside.before.retirementCash &&
        budget <= maxInput,
    );
    assert(BigInt(end!.timestamp) >= outside.before.lastRetirement + 1800n);
    const quoteArgs = [route, quote.target, token, budget];
    const quoteAt = { from: lp.address, ...at };
    const quotedShares = await executor.exactInput.staticCall(
      ...quoteArgs,
      0n,
      childAddress,
      end!.timestamp,
      quoteAt,
    );
    assert(
      quotedShares > 0n &&
        quotedShares < minimumShares &&
        minimumShares < outside.before.outstanding,
    );
    Object.assign(outside, {
      quoteAccount: lp.address,
      buyFeeBps,
      minimumShares,
      quotedShares,
      cappedQuoteError: await checkError(
        executor.exactInput.staticCall(
          ...quoteArgs,
          minimumShares,
          childAddress,
          end!.timestamp,
          quoteAt,
        ),
        executor.interface,
        "Slippage",
      ),
      strategyError: await checkError(
        childVault.executeRetirement.staticCall(budget, {
          from: holder,
          ...at,
        }),
        executor.interface,
        "Slippage",
      ),
    });
    await review(
      outside,
      childVault,
      market.token.symbol,
      "Retire shares into inventory",
      /Retirement budget/,
      formatUnits(budget, 6),
      /Execution exceeds the reviewed input\/output or treasury price\/liquidity limits/,
      true,
    );
  },
);

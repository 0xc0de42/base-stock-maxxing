import type { Result } from "ethers";
import { present } from "../../../scripts/lib/values.cts";
import { recordValue, stringValue } from "../../helpers/assert-values.cts";
import { poolPurchase } from "./pool-purchase.mts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  Addressable,
  Contract,
  formatUnits,
  getAddress,
  parseUnits,
} from "ethers";
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { launchFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";
import { seedReference } from "./reference.mts";

const wad = 10n ** 18n;
const priceScale = 10n ** 36n;
const tokenAbi = [
  ...erc20,
  "event Transfer(address indexed from,address indexed to,uint256 amount)",
];

await forkCase(
  "S1",
  "Accumulate a routed portfolio asset using funded USDC and a mature V3 reference.",
  "The review, receipt, vault balances and recorded collateral agree on the guarded spend and exact acquisition. The receipt timestamp starts the cooldown.",
  async (qa) => {
    const { app, manifest, result } = qa;
    const { launch: child } = await launchFixture(qa, {
      form: {
        name: "QA Strategy Asset",
        symbol: "QAS1A",
        buyTax: "1",
        sellTax: "1",
      },
    });
    if (manifest.venue === "bankr") {
      const trader = await qa.signer(3);
      const firstFill = await poolPurchase(
        qa.backend(3),
        {
          account: getAddress(trader.address),
          token: child.createdToken,
          amountIn: 1000000n,
          slippageBps: 100,
        },
        () => {},
      );
      qa.result.transactions.push({
        action: "Move Bankr one-sided curve into active liquidity",
        hash: firstFill.hash,
        block: firstFill.blockNumber,
      });
    }
    const { launch: parent } = await launchFixture(qa, {
      form: {
        name: "QA Accumulating Portfolio",
        symbol: "QAS1P",
        picks: [{ asset: child.createdToken, weight: "100" }],
        acc: "30",
        minStrategy: "0.000001",
      },
      funding: { mode: "inKind" },
    });
    const trader = await qa.signer(3);
    const vault = new Contract(present(parent.createdVault), vaultAbi, app);
    const asset = new Contract(present(child.createdToken), tokenAbi, app);
    const quote = new Contract(manifest.settlementToken, tokenAbi, app);
    assert.deepEqual([...(await vault.constituents())], [asset.target]);
    const [route] = await vault.route(asset.target);
    const key = {
      currency0: route.currency0,
      currency1: route.currency1,
      fee: Number(route.fee),
      tickSpacing: Number(route.tickSpacing),
      hooks: route.hooks,
    };
    assert.deepEqual(
      [
        ...(await new Contract(
          present(child.createdVault),
          vaultAbi,
          app,
        ).pool()),
      ],
      [...route],
    );
    const sale = await poolPurchase(
      qa.backend(3),
      {
        account: getAddress(trader.address),
        token: parent.createdToken,
        amountIn: 1000000n,
        slippageBps: 100,
      },
      (p: unknown) => {
        if (recordValue(p).hash) result.transactions.push(p);
      },
    );
    const debt = await vault.unclaimedRevenue();
    assert(debt > 0n);
    const claim = await (
      await vault.connect(trader).getFunction("claimRevenue")()
    ).wait();
    assert.equal(claim.status, 1);
    assert.equal(await vault.unclaimedRevenue(), 0n);
    result.transactions.push({
      action: "Fund accumulation cash from venue revenue",
      hash: claim.hash,
      block: claim.blockNumber,
      status: claim.status,
    });
    Object.assign(result, {
      child,
      parent,
      account: getAddress(trader.address),
      chainId: manifest.chainId,
      marketBuy: sale,
      collectedRevenue: debt,
    });
    const reference = (result.reference = await seedReference(
      qa,
      stringValue(asset.target),
      key,
    ));
    assert.equal(reference.referenceSqrt, reference.v4Sqrt);
    assert(reference.observationCardinality >= 2);
    const config = await vault.revenueConfig();
    assert.equal(config.accumulation, 3000n);
    assert.equal(config.minStrategyQuote, 1n);
    async function readState(block: number) {
      const at = { blockTag: block };
      const [
        header,
        cash,
        collateral,
        assetBalance,
        quoteBalance,
        lastAccumulation,
      ] = await Promise.all([
        app.getBlock(block),
        vault.accumulationCash(at),
        vault.collateralBalance(asset.target, at),
        asset.balanceOf(vault.target, at),
        quote.balanceOf(vault.target, at),
        vault.lastAccumulation(at),
      ]);
      return {
        block,
        blockHash: header!.hash,
        timestamp: header!.timestamp,
        cash,
        collateral,
        assetBalance,
        quoteBalance,
        lastAccumulation,
      };
    }
    const before = (result.before = await readState(
      await qa.rpc.getBlockNumber(),
    ));
    assert.equal(before.collateral, before.assetBalance);
    assert(
      before.cash >= config.minStrategyQuote &&
        BigInt(before.timestamp) >= before.lastAccumulation + 1800n,
    );
    const budget =
      before.cash < reference.maxInput ? before.cash : reference.maxInput;
    // Use a quarter of the limiting budget so the exact-output purchase fits both caps.
    const scaleWad =
      ((budget / 4n) * priceScale * wad) / (reference.high * before.collateral);
    const target = (before.collateral * scaleWad) / wad;
    const priceCap = (target * reference.high) / priceScale;
    const cap = budget < priceCap ? budget : priceCap;
    const simulated = await vault.executeAccumulation.staticCall(scaleWad, {
      from: trader.address,
      blockTag: before.block,
    });
    assert(
      target > 0n && simulated >= config.minStrategyQuote && simulated <= cap,
    );
    const evidenceLimits = (result.limits = {
      minimum: config.minStrategyQuote,
      scaleWad,
      target,
      priceCap,
      liquidityCap: reference.maxInput,
      availableCash: before.cash,
      effectiveCap: cap,
      simulated,
    });

    const tab = await qa.page();
    const wallet = await installWallet(tab, qa, 3, [vault.target], {
      connected: false,
    });
    const action = tab
      .locator("summary")
      .filter({ hasText: /^Accumulate basket assets$/ })
      .locator("..");
    try {
      await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
      await tab
        .getByRole("button", { name: "Connect wallet", exact: true })
        .first()
        .click();
      await tab
        .locator("#markets")
        .getByRole("button", { name: "Open QAS1P", exact: true })
        .click();
      await expect(
        tab.getByText(stringValue(vault.target), { exact: true }),
      ).toBeVisible();
      await tab
        .getByText("Basket, pool and revenue actions", { exact: true })
        .click();
      await action.locator("summary").first().click();
      await action
        .getByRole("textbox", { name: /Basket expansion factor/ })
        .fill(formatUnits(scaleWad, 18));
      await action.getByRole("button", { name: "Prepare review" }).click();
      const confirm = action.getByRole("button", {
        name: "Confirm transaction",
      });
      await expect(confirm).toBeEnabled({ timeout: 60000 });
      const [amount, symbol] = (
        await action
          .getByText("Expected settlement amount", { exact: true })
          .locator("..")
          .locator("p")
          .last()
          .innerText()
      ).split(" ");
      assert.equal(symbol, "USDC");
      assert.equal(parseUnits(amount.replaceAll(",", ""), 6), simulated);
      await action.getByText("Contract call details", { exact: true }).click();
      const review = (result.review = JSON.parse(
        await action.locator("pre").innerText(),
      ));
      assert.equal(review.from, trader.address);
      assert.equal(getAddress(review.to), vault.target);
      assert.equal(
        review.data,
        vault.interface.encodeFunctionData("executeAccumulation", [scaleWad]),
      );
      assert.equal(BigInt(review.value), 0n);
      assert.equal(review.chainId, manifest.chainId);
      await action.screenshot({
        path: path.join(qa.dir, "accumulation-review.png"),
      });
      await confirm.click();
      const status = action.getByText(/Transaction confirmed in block/);
      await expect(status).toBeVisible({ timeout: 90000 });
      const writes = wallet.calls.filter(
        (call) => call.method === "eth_sendTransaction",
      );
      assert.equal(writes.length, 1);
      const [request] = writes;
      const [tx, receipt] = await Promise.all([
        app.getTransaction(present(request.hash)),
        app.getTransactionReceipt(present(request.hash)),
      ]);
      assert.equal(receipt!.status, 1);
      assert.equal(tx!.nonce, request.nonce);
      assert.equal(tx!.from, trader.address);
      assert.equal(tx!.to, vault.target);
      assert.equal(tx!.data, review.data);
      assert.equal(tx!.value, 0n);
      assert.equal(tx!.chainId, BigInt(manifest.chainId));
      await expect(status).toContainText(receipt!.hash);
      result.transactions.push({
        ...request,
        action: "executeAccumulation",
        status: receipt!.status,
        block: receipt!.blockNumber,
        blockHash: receipt!.blockHash,
      });
      const after = (result.after = await readState(receipt!.blockNumber));
      assert.equal(after.blockHash, receipt!.blockHash);
      assert.deepEqual(before, await readState(receipt!.blockNumber - 1));
      function matchingEvents(
        contract: Contract,
        event: string,
        filter: (args: Result) => boolean,
      ) {
        const matches = receipt!.logs
          .filter(
            (l) =>
              l.address === contract.target &&
              l.topics[0] === contract.interface.getEvent(event)!.topicHash,
          )
          .map((l) => contract.interface.parseLog(l)!.args)
          .filter(filter);
        assert.equal(matches.length, 1, event);
        return matches[0];
      }
      const manager = getAddress(manifest.native.poolManager);
      const spent = matchingEvents(
        quote,
        "Transfer",
        (e) => e.from === vault.target && e.to === manager,
      ).amount;
      const acquired = matchingEvents(
        asset,
        "Transfer",
        (e) => e.from === manager && e.to === vault.target,
      ).amount;
      assert.deepEqual(
        [...matchingEvents(vault, "Accumulated", () => true)],
        [spent, scaleWad],
      );
      assert.equal(spent, simulated);
      assert.equal(acquired, target);
      assert.equal(before.cash - after.cash, spent);
      assert.equal(before.quoteBalance - after.quoteBalance, spent);
      assert.equal(after.collateral - before.collateral, acquired);
      assert.equal(after.assetBalance - before.assetBalance, acquired);
      assert.equal(after.lastAccumulation, BigInt(after.timestamp));
      const evidenceActual = (result.actual = {
        spent,
        acquired,
        cooldownStarted: after.timestamp,
        confirmation: await status.innerText(),
      });
      await expect(tab.locator("[data-live-block]")).toHaveAttribute(
        "data-live-block",
        String(after.block),
        { timeout: 60000 },
      );
      await expect(
        action.getByText("Prepare after the cooldown expires onchain."),
      ).toBeVisible();
      await action.screenshot({
        path: path.join(qa.dir, "accumulation-confirmed.png"),
      });
    } catch (error) {
      result.browserText = (
        await tab
          .locator("body")
          .innerText({ timeout: 5000 })
          .catch(() => "")
      ).slice(-6000);
      await tab
        .screenshot({ path: path.join(qa.dir, "failure.png"), timeout: 5000 })
        .catch(() => {});
      throw error;
    }
  },
);

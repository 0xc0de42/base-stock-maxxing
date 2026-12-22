import { present } from "../../../scripts/lib/values.cts";
import { recordValue, arrayValue } from "../../helpers/assert-values.cts";
import { poolPurchase } from "./pool-purchase.mts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { exactAmount } from "../../helpers/browser-amount.mts";
import {
  Addressable,
  BlockTag,
  Contract,
  getAddress,
} from "ethers";
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import { ledgerFor, trackerFor, tradingTerms } from "./native-reads.mts";
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { launchRewardFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";

await forkCase(
  "R1",
  "Buy a taxed portfolio, then collect its venue fees from the treasury review.",
  "The native escrow debt clears in one confirmed call. The vault receives that exact amount and books the integer-rounded creator and strategy allocations.",
  async (qa) => {
    const { app, manifest, result, dir } = qa;
    const {
      token,
      vault: address,
      holder,
      fills,
    } = await launchRewardFixture(qa);
    const vault = new Contract(present(address), vaultAbi, app);
    const share = new Contract(present(token), erc20, app);
    const quote = new Contract(
      manifest.settlementToken,
      [
        ...erc20,
        "event Transfer(address indexed from,address indexed to,uint256 value)",
      ],
      app,
    );
    const [ledger, holderState, config, decimals, symbol] = await Promise.all([
      ledgerFor(qa, present(address), present(token)),
      trackerFor(qa, present(token)),
      vault.revenueConfig(),
      quote.decimals(),
      share.symbol(),
    ]);
    const { debt, poolId } = ledger;
    const { tracker, minimum, excluded: isExcluded, earned } = holderState;
    const terms = await tradingTerms(qa, present(token), poolId);
    assert(terms.buyTaxRate > 0n);
    assert.equal(decimals, 6n);
    const weights = {
      denominator: config.denominator,
      accumulation: config.accumulation,
      retirement: config.retirement,
    };
    assert.deepEqual(weights, {
      denominator: 5000n,
      accumulation: 1500n,
      retirement: 1000n,
    });
    Object.assign(result, {
      account: holder,
      chainId: manifest.chainId,
      token,
      vault: address,
      settlementToken: quote.target,
      quoteDecimals: decimals,
      escrow: ledger.address,
      tracker: tracker.target,
      minimumHoldingRaw: minimum,
      poolId,
      buyTaxRate: terms.buyTaxRate,
      weights,
      trades: [],
    });

    // An uneven trade amount exercises integer rounding when allocating the escrow collection.
    fills.push(
      await poolPurchase(
        qa.backend(3),
        { account: holder, token, amountIn: 1000193n, slippageBps: 100 },
        (progress: unknown) => {
          if (recordValue(progress).hash) result.transactions.push(progress);
        },
      ),
    );
    for (const fill of fills) {
      const at = { blockTag: fill.blockNumber },
        prior = { blockTag: fill.blockNumber - 1 };
      const [
        receipt,
        beforeDebt,
        afterDebt,
        beforeShares,
        afterShares,
        excluded,
        claimable,
      ] = await Promise.all([
        app.getTransactionReceipt(fill.hash),
        debt(prior.blockTag),
        debt(at.blockTag),
        share.balanceOf(holder, prior),
        share.balanceOf(holder, at),
        isExcluded(holder, prior),
        earned(holder, at),
      ]);
      assert.equal(receipt!.status, 1);
      assert.equal(receipt!.from, holder);
      assert.equal(afterShares - beforeShares, fill.received);
      assert(afterDebt > beforeDebt);
      const eligibleAtStart =
        !excluded && beforeShares > 0n && beforeShares >= minimum;
      if (recordValue(recordValue(result).trades).length)
        assert(eligibleAtStart && claimable > 0n);
      arrayValue(recordValue(result).trades).push({
        ...fill,
        blockHash: receipt!.blockHash,
        beforeDebt,
        afterDebt,
        beforeShares,
        afterShares,
        eligibleAtStart,
        excluded,
        claimable,
      });
    }

    async function readVault(block: BlockTag) {
      const at = { blockTag: block };
      const [
        header,
        balance,
        collateral,
        creator,
        accumulation,
        retirement,
        pending,
        venueDebt,
        vaultDebt,
      ] = await Promise.all([
        app.getBlock(block),
        quote.balanceOf(address, at),
        vault.collateralBalance(quote.target, at),
        vault.creatorCredit(at),
        vault.accumulationCash(at),
        vault.retirementCash(at),
        vault.pendingRevenue(at),
        debt(block),
        vault.unclaimedRevenue(at),
      ]);
      assert.equal(venueDebt, vaultDebt);
      assert.deepEqual([...pending], [0n, 0n, 0n]);
      assert.equal(balance, collateral + creator + accumulation + retirement);
      return {
        block,
        hash: header!.hash,
        balance,
        collateral,
        creator,
        accumulation,
        retirement,
        venueDebt,
        pending: [...pending],
      };
    }

    const tab = await qa.page();
    const wallet = await installWallet(tab, qa, 3, [address], {
      connected: false,
    });
    const treasury = tab.locator("section").filter({
      has: tab.getByRole("heading", {
        name: "Where trading fees go",
        exact: true,
      }),
    });
    const vaultDetail = tab.locator("section").filter({
      has: tab.getByText(present(address), { exact: true }),
    });
    const collect = tab
      .locator("summary")
      .filter({ hasText: /^Collect venue revenue$/ })
      .locator("..");
    async function checkDisplay(
      state: Awaited<ReturnType<typeof readVault>>,
      label: string,
    ) {
      // The shell and token detail refresh independently. Wait for the detail
      // that owns the treasury amounts, not the shell's data-live-block marker.
      const detailBlock = vaultDetail.getByText(`Snapshot block ${state.block}`, {
        exact: true,
      });
      await expect(detailBlock).toBeVisible({ timeout: 60000 });
      const displayed: Record<string, string> = {};
      const exactDisplayed: Record<string, string> = {};
      for (const [key, name] of Object.entries({
        creator: "Creator revenue",
        accumulation: "Cash to buy assets",
        retirement: "Buyback cash",
        venueDebt: "Uncollected venue fees",
      })) {
        const cell = treasury.getByText(name, { exact: true }).locator("../dd");
        await expect(cell).toBeVisible();
        const amount = await exactAmount(cell, "USDC", Number(decimals));
        displayed[key] = amount.text;
        exactDisplayed[key] = amount.exact;
        assert.equal(
          amount.raw,
          state[key as "creator" | "accumulation" | "retirement" | "venueDebt"],
          `R1 ${label}: displayed ${key} must match the vault at block ${state.block}`,
        );
      }
      await expect(detailBlock).toBeVisible();
      Object.assign(state, { displayed, exactDisplayed });
      await treasury.screenshot({
        path: path.join(dir, label + "-treasury.png"),
      });
    }
    try {
      await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
      await tab
        .getByRole("button", { name: "Connect wallet", exact: true })
        .first()
        .click();
      await tab
        .locator("#markets")
        .getByRole("button", { name: "Open " + symbol, exact: true })
        .click();
      await expect(
        tab.getByText(present(address), { exact: true }),
      ).toBeVisible();
      const before = (result.before = await readVault(
        fills.at(-1)!.blockNumber,
      ));
      assert(before.venueDebt > 0n);
      // A fresh vault has never booked revenue, so both carried division remainders start at zero.
      assert.equal(
        before.creator + before.accumulation + before.retirement,
        0n,
      );
      const strategyWeight = weights.accumulation + weights.retirement;
      const strategyNumerator = before.venueDebt * strategyWeight;
      const strategy = strategyNumerator / weights.denominator;
      const accumulationNumerator = strategy * weights.accumulation;
      const accumulation = accumulationNumerator / strategyWeight;
      const expected = {
        creator: before.venueDebt - strategy,
        accumulation,
        retirement: strategy - accumulation,
      };
      const evidenceRounding = (result.rounding = {
        strategyRemainder: strategyNumerator % weights.denominator,
        accumulationRemainder: accumulationNumerator % strategyWeight,
        expected,
      });
      assert(
        evidenceRounding.strategyRemainder ||
          evidenceRounding.accumulationRemainder,
        "Expected fractional strategy allocation",
      );
      await checkDisplay(before, "before");
      await tab
        .getByText("Basket, pool and revenue actions", { exact: true })
        .click();
      await collect.locator("summary").first().click();
      await collect.getByRole("button", { name: "Prepare review" }).click();
      const confirm = collect.getByRole("button", {
        name: "Confirm transaction",
      });
      await expect(confirm).toBeEnabled({ timeout: 60000 });
      await collect.getByText("Contract call details", { exact: true }).click();
      const review = JSON.parse(await collect.locator("pre").innerText());
      assert.equal(review.from, holder);
      assert.equal(getAddress(review.to), address);
      assert.equal(review.chainId, manifest.chainId);
      assert.equal(BigInt(review.value), 0n);
      assert.equal(
        review.data,
        vault.interface.encodeFunctionData("claimRevenue"),
      );
      await collect.screenshot({
        path: path.join(dir, "collection-review.png"),
      });
      await confirm.click();
      const status = collect.getByText(/Transaction confirmed in block/);
      await expect(status).toBeVisible({ timeout: 90000 });
      const writes = wallet.calls.filter(
        (entry) => entry.method === "eth_sendTransaction",
      );
      assert.equal(writes.length, 1);
      const [request] = writes;
      const [tx, receipt] = await Promise.all([
        app.getTransaction(present(request.hash)),
        app.getTransactionReceipt(present(request.hash)),
      ]);
      assert.equal(receipt!.status, 1);
      await expect(status).toContainText(receipt!.hash);
      assert.equal(request.nonce, tx!.nonce);
      assert.equal(request.calldata, tx!.data);
      assert.equal(tx!.data, review.data);
      assert.equal(request.account, tx!.from);
      assert.equal(request.destination, tx!.to);
      assert.equal(request.destination, address);
      assert.equal(BigInt(request.chainId), tx!.chainId);
      assert.equal(tx!.value, 0n);
      result.transactions.push({
        ...request,
        action: "claimRevenue",
        block: receipt!.blockNumber,
        blockHash: receipt!.blockHash,
        status: receipt!.status,
        gasFeeWei: receipt!.fee,
      });
      result.review = review;
      const evidenceConfirmation = (result.confirmation =
        await status.innerText());
      const after = (result.after = await readVault(receipt!.blockNumber));
      assert.equal(after.hash, receipt!.blockHash);
      assert.equal(after.venueDebt, 0n, "R1: collection must clear the venue debt");
      assert.equal(after.balance - before.balance, before.venueDebt,
        "R1: the vault must receive exactly the collected debt");
      assert.equal(after.collateral, before.collateral,
        "R1: revenue collection must preserve collateral");
      const transfers = receipt!.logs
        .filter(
          (log: { address: string | Addressable; topics: readonly string[] }) =>
            log.address === quote.target &&
            log.topics[0] === quote.interface.getEvent("Transfer")!.topicHash,
        )
        .map((log) => ({
          index: log.index,
          args: quote.interface.parseLog(log)!.args,
        }))
        .filter((log) => log.args.to === address);
      assert.equal(transfers.length, 1);
      const transfer = transfers[0];
      assert.equal(transfer.args.value, before.venueDebt);
      const synced = receipt!.logs.filter(
        (log) =>
          log.address === address &&
          log.topics[0] ===
            vault.interface.getEvent("RevenueSynced")!.topicHash,
      );
      assert.equal(synced.length, 1);
      assert(synced[0].index > transfer.index);
      const actual = [...vault.interface.parseLog(synced[0])!.args];
      assert.deepEqual(actual, [
        expected.creator,
        expected.accumulation,
        expected.retirement,
      ], "R1: RevenueSynced must contain the independently rounded allocations");
      for (const key of Object.keys(expected) as (keyof typeof expected)[])
        assert.equal(after[key] - before[key], expected[key],
          `R1: on-chain ${key} credit must increase by its allocation`);
      assert.equal(
        actual.reduce((sum, amount) => sum + amount, 0n),
        before.venueDebt,
        "R1: all revenue allocations must sum to the collected debt",
      );
      const evidenceReceiptEvents = (result.receiptEvents = {
        transfer: {
          index: transfer.index,
          from: transfer.args.from,
          to: address,
          amount: transfer.args.value,
        },
        revenueSynced: {
          index: synced[0].index,
          creator: actual[0],
          accumulation: actual[1],
          retirement: actual[2],
        },
      });
      await checkDisplay(after, "after");
    } catch (error) {
      result.browserText = (
        await tab
          .locator("body")
          .innerText({ timeout: 5000 })
          .catch(() => "")
      ).slice(-6000);
      await tab
        .screenshot({ path: path.join(dir, "failure.png"), timeout: 5000 })
        .catch(() => {});
      throw error;
    }
  },
);

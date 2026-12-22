import { stringValue } from "../../helpers/assert-values.cts";
import { present } from "../../../scripts/lib/values.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { Addressable, Contract, getAddress } from "ethers";
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { launchNestedFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";

const sharesAbi = [
  ...erc20,
  "function approve(address,uint256)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
];

await forkCase(
  "N3",
  "Redeem one parent share in kind from a holder with an existing child-share balance.",
  "The wallet receives the previewed child shares from the parent's recorded and actual collateral. The child's underlying collateral and outstanding supply stay constant.",
  async (qa) => {
    const { app, dir, result } = qa;
    const { child, parent } = await launchNestedFixture(qa);
    const childVault = new Contract(
      present(child.launch.createdVault),
      vaultAbi,
      app,
    );
    const parentVault = new Contract(
      present(parent.launch.createdVault),
      vaultAbi,
      app,
    );
    const childToken = new Contract(
      present(child.launch.createdToken),
      sharesAbi,
      app,
    );
    const parentToken = new Contract(
      present(parent.launch.createdToken),
      sharesAbi,
      app,
    );
    assert.deepEqual(
      [...(await parentVault.constituents())],
      [childToken.target],
    );
    const underlying = (await childVault.constituents()).map(
      (address: string | Addressable) => new Contract(address, erc20, app),
    );
    assert(underlying.length > 0);
    const quantity = 10n ** (await parentToken.decimals());
    const tab = await qa.page();
    const { account, calls } = await installWallet(
      tab,
      qa,
      2,
      [parentVault.target, parentToken.target],
      { connected: false },
    );
    assert.equal(account, parent.creator);
    Object.assign(result, {
      account,
      chainId: qa.manifest.chainId,
      child: child.launch,
      parent: parent.launch,
      sharesRaw: quantity,
    });

    async function state(block: number) {
      const at = { blockTag: block };
      const [
        header,
        holderChild,
        holderParent,
        parentRecorded,
        parentActual,
        parentOutstanding,
        parentInventory,
        childOutstanding,
        childCollateral,
      ] = await Promise.all([
        app.getBlock(block),
        childToken.balanceOf(account, at),
        parentToken.balanceOf(account, at),
        parentVault.collateralBalance(childToken.target, at),
        childToken.balanceOf(parentVault.target, at),
        parentVault.outstandingSupply(at),
        parentVault.inventory(at),
        childVault.outstandingSupply(at),
        Promise.all(
          underlying.map(async (asset) => {
            const [recorded, actual] = await Promise.all([
              childVault.collateralBalance(asset.target, at),
              asset.balanceOf(childVault.target, at),
            ]);
            return { address: asset.target, recorded, actual };
          }),
        ),
      ]);
      return {
        block,
        hash: header!.hash,
        holderChild,
        holderParent,
        parentRecorded,
        parentActual,
        parentOutstanding,
        parentInventory,
        childOutstanding,
        childCollateral,
      };
    }

    await tab.context().tracing.start({ screenshots: true, snapshots: true });
    try {
      await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
      await tab
        .getByRole("button", { name: "Connect wallet", exact: true })
        .first()
        .click();
      await tab
        .locator("#markets")
        .getByRole("button", {
          name: "Open " + parent.review.draft.symbol,
          exact: true,
        })
        .click();
      await expect(
        tab.getByText(stringValue(parentToken.target), { exact: true }),
      ).toBeVisible();
      await tab
        .getByText("Basket, pool and revenue actions", { exact: true })
        .click();
      const panel = tab
        .locator("section")
        .filter({
          has: tab.getByRole("heading", {
            name: "Basket and pool",
            exact: true,
          }),
        })
        .last();
      const review = panel.locator("section").filter({
        has: tab.getByRole("heading", {
          name: "Review transaction",
          exact: true,
        }),
      });
      await panel
        .getByLabel("Basket or pool action")
        .selectOption("redeemInKind");
      await panel.getByLabel(/Shares to redeem/).fill("1");
      await panel.getByRole("button", { name: "Prepare review" }).click();
      await expect(review).toBeVisible();
      const approve = review.getByRole("button", {
        name: "Approve bounded amounts",
      });
      if (await approve.count()) await approve.click();
      const confirm = review.getByRole("button", {
        name: "Confirm transaction",
      });
      await expect(confirm).toBeEnabled({ timeout: 60000 });
      const block = Number(
        (await review.innerText())
          .match(/Block ([\d,]+) ·/)![1]
          .replaceAll(",", ""),
      );
      const before = (result.before = await state(block));
      assert(before.holderChild > 0n && before.holderParent >= quantity);
      assert(
        before.childCollateral.every(
          (row) => row.recorded > 0n && row.recorded === row.actual,
        ),
      );
      assert.equal(before.parentRecorded, before.parentActual);
      const [preview] = await parentVault.previewRedeem(quantity, {
        blockTag: block,
      });
      assert(preview > 0n);
      assert.equal(
        preview,
        (before.parentRecorded * quantity) / before.parentOutstanding,
      );
      const displayed = review
        .locator("li")
        .filter({ hasText: child.review.draft.symbol })
        .getByTitle(String(preview), { exact: true });
      await expect(displayed).toHaveAttribute("title", String(preview));
      await review.getByText("Contract call details", { exact: true }).click();
      const details = JSON.parse(await review.locator("pre").innerText());
      assert.equal(details.chainId, qa.manifest.chainId);
      assert.equal(getAddress(details.from), account);
      assert.equal(getAddress(details.to), parentVault.target);
      const [reviewedQuantity, minima, minQuote, deadline] =
        parentVault.interface.decodeFunctionData("redeemInKind", details.data);
      assert.equal(reviewedQuantity, quantity);
      assert.deepEqual([...minima], [preview]);
      assert.equal(minQuote, 0n);
      const evidenceReview = (result.review = {
        block,
        childSharesRaw: preview,
        displayed: await displayed.innerText(),
        minima: [...minima],
        deadline,
        details,
      });
      await review.screenshot({
        path: path.join(dir, "redemption-review.png"),
      });
      await confirm.click();
      const confirmed = panel.getByText(/Transaction confirmed in block/);
      await expect(confirmed).toBeVisible({ timeout: 90000 });
      const requests = calls.filter(
        (call) => call.method === "eth_sendTransaction",
      );
      let receipt;
      for (const call of requests) {
        const [tx, mined] = await Promise.all([
          app.getTransaction(present(call.hash)),
          app.getTransactionReceipt(present(call.hash)),
        ]);
        assert.equal(mined!.status, 1);
        assert.equal(tx!.from, account);
        assert.equal(tx!.nonce, call.nonce);
        assert.equal(Number(tx!.chainId), qa.manifest.chainId);
        assert.equal(tx!.to, call.destination);
        assert.equal(tx!.data, call.calldata);
        assert.equal(tx!.value, 0n);
        if (tx!.to === parentToken.target) {
          assert.deepEqual(
            [...parentToken.interface.decodeFunctionData("approve", tx!.data)],
            [parentVault.target, quantity],
          );
        } else {
          assert.equal(tx!.to, parentVault.target);
          assert.equal(tx!.data, details.data);
          assert.equal(receipt, undefined, "Expected one confirmed redemption");
          receipt = mined;
        }
        result.transactions.push({
          ...call,
          action: tx!.to === parentToken.target ? "Approval" : "Redemption",
          status: mined!.status,
          block: mined!.blockNumber,
          blockHash: mined!.blockHash,
        });
      }
      assert(receipt);
      await expect(confirmed).toContainText(receipt.hash);
      const events = (contract: Contract, name: string) =>
        receipt.logs
          .filter(
            (log: {
              address: string | Addressable;
              topics: readonly string[];
            }) =>
              log.address === contract.target &&
              log.topics[0] === contract.interface.getEvent(name)!.topicHash,
          )
          .map(
            (log: { topics: ReadonlyArray<string>; data: string }) =>
              contract.interface.parseLog(log)!.args,
          );
      const redemptions = events(parentVault, "RedeemedInKind");
      assert.equal(redemptions.length, 1);
      const [event] = redemptions;
      assert.equal(event.holder, account);
      assert.equal(event.shares, quantity);
      assert.deepEqual([...event.amounts], [preview]);
      assert.equal(event.strategyQuote, 0n);
      const transfers = events(childToken, "Transfer").map(
        (args: Iterable<unknown>) => [...args],
      );
      assert.deepEqual(transfers, [[parentVault.target, account, preview]]);
      const evidenceEvents = (result.events = {
        redeemed: {
          holder: event.holder,
          shares: event.shares,
          amounts: [...event.amounts],
        },
        childTransfer: transfers[0],
      });
      const after = (result.after = await state(receipt.blockNumber));
      assert.equal(after.hash, receipt.blockHash);
      assert.equal(after.holderChild - before.holderChild, preview);
      assert.equal(before.parentActual - after.parentActual, preview);
      assert.equal(before.parentRecorded - after.parentRecorded, preview);
      assert.equal(
        before.parentOutstanding - after.parentOutstanding,
        quantity,
      );
      assert.equal(before.holderParent - after.holderParent, quantity);
      assert.equal(after.parentInventory - before.parentInventory, quantity);
      assert.equal(after.childOutstanding, before.childOutstanding);
      assert.deepEqual(after.childCollateral, before.childCollateral);
      const liveBlock = tab.locator("[data-live-block]");
      await expect
        .poll(
          async () => Number(await liveBlock.getAttribute("data-live-block")),
          { timeout: 60000 },
        )
        .toBeGreaterThanOrEqual(receipt.blockNumber);
      const evidenceUi = (result.ui = {
        confirmation: await confirmed.innerText(),
        block: Number(await liveBlock.getAttribute("data-live-block")),
      });
      await panel.screenshot({
        path: path.join(dir, "redemption-confirmed.png"),
      });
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
    } finally {
      await tab.context().tracing.stop({ path: path.join(dir, "trace.zip") });
    }
  },
);

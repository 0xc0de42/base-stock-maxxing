import { decodedEvent } from "../../helpers/event-log.cts";
import { present } from "../../../scripts/lib/values.cts";
import { arrayValue } from "../../helpers/assert-values.cts";
import { emptyCatalogPage } from "./catalog-fixture.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { Contract, getAddress, parseUnits } from "ethers";
import { fundAndCloseEpoch, claimFormerEpoch } from "./bankr-epoch.mts";
import { trackerFor } from "./native-reads.mts";
import { installWallet } from "./browser-wallet.mts";
import { launchRewardFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";
import { ForkContext } from "./fixture.mts";

const transfer =
  "event Transfer(address indexed from,address indexed to,uint256 value)";

export async function runHolderClaim(qa: ForkContext) {
  const { app, dir, result } = qa;
  const { token, vault, holder } = await launchRewardFixture(qa);
  const shares = new Contract(
    present(token),
    [...erc20, "function transfer(address,uint256) returns(bool)"],
    app,
  );
  const {
    tracker,
    rewardToken,
    excluded: isExcluded,
    minimum,
    earned,
  } = await trackerFor(qa, present(token));
  const isBankr = qa.manifest.venue === "bankr";
  const formerHolder = isBankr && result.id === "R2";
  if (formerHolder) {
    const prior = await fundAndCloseEpoch(qa, tracker, holder);
    const held = await shares.balanceOf(holder);
    const accrued = await earned(holder, { blockTag: "latest" });
    assert(held > 0n && accrued > 0n);
    const recipient = (await qa.signer(4)).address;
    const receipt = await (
      await shares.connect(await qa.signer(3)).getFunction("transfer")(
        recipient,
        held,
      )
    ).wait();
    assert.equal(receipt.status, 1);
    assert.equal(await shares.balanceOf(holder), 0n);
    assert.equal(
      await earned(holder, { blockTag: receipt.blockNumber }),
      accrued,
    );
    await claimFormerEpoch(qa, vault, tracker, holder, prior);
    result.transactions.push({
      action: "Transfer all shares after reward accrual",
      recipient,
      held,
      accrued,
      hash: receipt.hash,
      block: receipt.blockNumber,
    });
  }
  const head = await app.getBlock("latest");
  const at = { blockTag: head!.number };
  const reward = new Contract(rewardToken, [...erc20, transfer], app);
  assert.equal(reward.target, getAddress(qa.manifest.settlementToken));
  const [
    receiver,
    excluded,
    held,
    claimable,
    balance,
    decimals,
    symbol,
    shareSymbol,
  ] = await Promise.all([
    isBankr ? holder : tracker.receiverOf(holder, at),
    isExcluded(holder, at),
    shares.balanceOf(holder, at),
    earned(holder, at),
    reward.balanceOf(holder, at),
    reward.decimals(at),
    reward.symbol(at),
    shares.symbol(at),
  ]);
  assert.equal(receiver, holder);
  assert.equal(excluded, false);
  if (formerHolder) assert.equal(held, 0n);
  else assert(held > 0n && held >= minimum);
  assert(
    claimable > 0n,
    "Reward fixture must provide a positive withdrawable balance",
  );
  const claim = (result.claim = {
    holder,
    formerHolder,
    receiver,
    token,
    vault,
    tracker: tracker.target,
    reward: reward.target,
    rewardSymbol: symbol,
    rewardDecimals: Number(decimals),
    minimumHoldingRaw: minimum,
    heldRaw: held,
    excluded,
    before: {
      block: head!.number,
      blockHash: head!.hash,
      claimableRaw: claimable,
      beneficiaryBalanceRaw: balance,
    },
  });

  const tab = await qa.page();
  const { calls, account } = await installWallet(tab, qa, 3, [tracker.target]);
  assert.equal(account, holder);
  const signing = () =>
    calls.filter((c) => /sendTransaction|sign|sendCalls/i.test(c.method));
  const claimSummary = tab.getByText("Claim holder rewards", { exact: true });
  const panel = claimSummary.locator("..");
  const snapshot = tab.locator("[data-live-block]");
  const claimLine = panel.getByText(
    new RegExp("^Claimable · .* " + symbol + "$"),
  );
  const errors: unknown = [];
  tab.on("pageerror", (error) => arrayValue(errors).push(error.message));
  try {
    await tab.route("**/api/assets?**", emptyCatalogPage);
    await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
    await tab
      .locator("#markets")
      .getByRole("button", { name: "Open " + shareSymbol, exact: true })
      .click();
    await tab
      .getByText("Basket, pool and revenue actions", { exact: true })
      .click();
    await claimSummary.click();
    await expect(
      panel.getByText(
        "Currently earning rewards · " + (formerHolder ? "No" : "Yes"),
        { exact: true },
      ),
    ).toBeVisible({ timeout: 60000 });
    await expect(snapshot).toHaveAttribute(
      "data-live-block",
      String(head!.number),
      { timeout: 60000 },
    );
    const uiClaimable = await claimLine.innerText();
    Object.assign(claim.before, { uiClaimable });
    const [, amountText, displayedSymbol] = /^Claimable · ([\d.]+) (\S+)$/.exec(
      uiClaimable,
    )!;
    assert.equal(displayedSymbol, symbol);
    assert.equal(parseUnits(amountText, decimals), claimable);

    await panel
      .getByRole("button", { name: "Prepare review", exact: true })
      .click();
    const confirm = panel.getByRole("button", {
      name: "Confirm transaction",
      exact: true,
    });
    await expect(confirm).toBeEnabled({ timeout: 60000 });
    const review = JSON.parse(
      present(await panel.locator("pre").textContent()),
    );
    assert.equal(getAddress(review.from), holder);
    assert.equal(getAddress(review.to), tracker.target);
    assert.equal(Number(review.chainId), qa.manifest.chainId);
    assert.equal(BigInt(review.value), 0n);
    if (isBankr)
      assert.equal(review.data, tracker.interface.encodeFunctionData("claim"));
    else
      assert.deepEqual(
        [
          ...tracker.interface.decodeFunctionData(
            "withdrawDividendsFor",
            review.data,
          ),
        ],
        [holder, false],
      );
    assert.equal(signing().length, 0);
    await panel.screenshot({ path: path.join(dir, "claim-review.png") });
    await confirm.click();
    const status = panel.getByText(/Transaction confirmed in block/);
    await expect(status).toBeVisible({ timeout: 60000 });
    assert.equal(signing().length, 1);
    const [request] = signing();
    assert.equal(request.method, "eth_sendTransaction");
    const [tx, receipt] = await Promise.all([
      app.getTransaction(present(request.hash)),
      app.getTransactionReceipt(present(request.hash)),
    ]);
    assert.equal(receipt?.status, 1);
    assert.equal(tx!.chainId, BigInt(qa.manifest.chainId));
    assert.equal(tx!.from, holder);
    assert.equal(tx!.to, tracker.target);
    assert.equal(tx!.nonce, request.nonce);
    assert.equal(tx!.value, 0n);
    assert.equal(tx!.data, review.data);
    assert.equal(request.calldata, review.data);
    await expect(status).toContainText(receipt.hash);
    result.transactions.push({
      ...request,
      action: "claimRewards",
      receiptBlock: receipt.blockNumber,
      blockHash: receipt.blockHash,
      status: receipt.status,
      gasFeeWei: receipt.fee,
    });

    const payoutFilter = reward.filters.Transfer(tracker.target, holder);
    const payouts = await reward.queryFilter(
      payoutFilter,
      receipt.blockNumber,
      receipt.blockNumber,
    );
    assert.equal(payouts.length, 1);
    const [payout] = payouts;
    assert.equal(payout.transactionHash, receipt.hash);
    assert.equal(decodedEvent(payout).args.value, claimable);
    const after = { blockTag: receipt.blockNumber };
    const [remaining, finalBalance] = await Promise.all([
      earned(holder, after),
      reward.balanceOf(holder, after),
    ]);
    assert.equal(remaining, 0n);
    assert.equal(finalBalance - balance, claimable);
    await expect
      .poll(
        async () => Number(await snapshot.getAttribute("data-live-block")),
        { timeout: 60000 },
      )
      .toBeGreaterThanOrEqual(receipt.blockNumber);
    if (isBankr) await expect(claimLine).toHaveCount(0, { timeout: 60000 });
    else
      await expect(claimLine).toHaveText("Claimable · 0 " + symbol, {
        timeout: 60000,
      });
    const uiBlock = Number(await snapshot.getAttribute("data-live-block"));
    assert.equal(await earned(holder, { blockTag: uiBlock }), 0n);
    Object.assign(claim, {
      payout: {
        hash: receipt.hash,
        block: receipt.blockNumber,
        index: payout.index,
        token: payout.address,
        from: decodedEvent(payout).args.from,
        to: decodedEvent(payout).args.to,
        raw: decodedEvent(payout).args.value,
      },
    });
    Object.assign(claim, {
      after: {
        block: receipt.blockNumber,
        blockHash: receipt.blockHash,
        claimableRaw: remaining,
        beneficiaryBalanceRaw: finalBalance,
        uiBlock,
        uiClaimable: await claimLine.allInnerTexts(),
        uiStatus: await status.innerText(),
      },
    });
    assert.deepEqual(errors, []);
    await panel.screenshot({ path: path.join(dir, "claim-confirmed.png") });
    return {
      tab,
      panel,
      calls,
      holder,
      tracker,
      reward,
      receipt,
      payoutFilter,
      earned,
    };
  } catch (error) {
    result.pageErrors = errors;
    result.walletWrites = signing();
    await tab
      .screenshot({ path: path.join(dir, "claim-failure.png"), timeout: 5000 })
      .catch(() => {});
    throw error;
  }
}

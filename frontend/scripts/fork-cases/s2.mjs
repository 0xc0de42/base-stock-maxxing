import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { Contract, formatUnits, getAddress } from "ethers";
import vaultAbi from "../../src/fusion/live/abis/FusionVault.json" with { type: "json" };
import guardArtifact from "../../../contracts/dist/V3TwapGuard.json" with { type: "json" };
import { installWallet } from "./browser-wallet.mjs";
import { forkCase } from "./fixture.mjs";
import { launchRewardFixture } from "./launch.mjs";
import { erc20 } from "./market-reference.mjs";
import { seedReference } from "./reference.mjs";

await forkCase("S2", "Execute a funded retirement from the treasury and simulate the same budget at both cooldown boundaries.",
  "The buyback debits strategy cash, reduces outstanding shares and credits inventory. The repeat call reverts at +1,799s and returns shares at +1,800s.",
  async qa => {
    const { app, rpc, result, manifest, dir } = qa;
    const { token, vault: address, holder, fills } = await launchRewardFixture(qa);
    const signer = await qa.signer(3);
    const backend = qa.backend(3);
    const market = await backend.loadMarket(address, holder);
    const vault = new Contract(address, vaultAbi, app);
    const shares = new Contract(token, [...erc20, "function dividend() view returns(address)"], app);
    const quote = new Contract(manifest.settlementToken, erc20, app);
    const guard = new Contract(manifest.contracts.guard, guardArtifact.abi, app);
    const custody = new Contract(manifest.contracts.inventory, ["function balanceOf(address,address) view returns(uint256)"], app);
    const tracker = new Contract(await shares.dividend(), ["function excludedFromDividends(address) view returns(bool)",
      "function minimumDividendHolding() view returns(uint256)", "function withdrawableDividendOf(address) view returns(uint256)"], app);
    const atTrade = { blockTag: fills[1].blockNumber - 1 };
    const [excluded, minimumHolding, holderShares, accrued, debt, shareDecimals, quoteDecimals] = await Promise.all([
      tracker.excludedFromDividends(holder, atTrade), tracker.minimumDividendHolding(atTrade), shares.balanceOf(holder, atTrade),
      tracker.withdrawableDividendOf(holder), vault.unclaimedRevenue(), shares.decimals(), quote.decimals(),
    ]);
    assert(!excluded && holderShares > 0n && holderShares >= minimumHolding && accrued > 0n && debt > 0n);
    assert.equal(shareDecimals, 18n);
    assert.equal(quoteDecimals, 6n);
    Object.assign(result, { account: holder, chainId: manifest.chainId, token, vault: address, quote: quote.target,
      shareDecimals, quoteDecimals, qualifyingHolder: { tracker: tracker.target, minimumHolding, holderShares, excluded, accrued,
        blockBeforeSecondTrade: atTrade.blockTag }, trades: fills });
    const collect = await vault.connect(signer).claimRevenue();
    const collected = await collect.wait();
    assert.equal(collected.status, 1);
    const synced = collected.logs.filter(l => l.address === address && l.topics[0] === vault.interface.getEvent("RevenueSynced").topicHash);
    assert.equal(synced.length, 1);
    const [creator, accumulation, retirement] = vault.interface.parseLog(synced[0]).args;
    assert.equal(creator + accumulation + retirement, debt);
    assert.equal(await vault.unclaimedRevenue({ blockTag: collected.blockNumber }), 0n);
    result.transactions.push({ action: "Collect taxed market revenue", hash: collect.hash, status: collected.status,
      block: collected.blockNumber, blockHash: collected.blockHash, account: collect.from, nonce: collect.nonce,
      destination: collect.to, calldata: collect.data, allocations: { creator, accumulation, retirement } });
    result.reference = await seedReference(qa, token, market.pool);

    const budget = 5000n;
    const request = { kind: "retire", vault: address, budget };
    assert(budget >= market.revenue.minStrategyQuote && retirement >= 2n * budget && result.reference.maxInput >= budget);
    const simulate = block => vault.executeRetirement.staticCall(budget, { from: holder, blockTag: block });
    const calldata = vault.interface.encodeFunctionData("executeRetirement", [budget]);
    result.budgetRaw = budget;

    async function state(block) {
      const at = { blockTag: block };
      const [cash, vaultUsdc, outstanding, inventory, custodyCredit, fixedSupply, lastRetirement, nonce] = await Promise.all([
        vault.retirementCash(at), quote.balanceOf(address, at), vault.outstandingSupply(at), vault.inventory(at),
        custody.balanceOf(token, address, at), shares.totalSupply(at), vault.lastRetirement(at), app.getTransactionCount(holder, block),
      ]);
      assert.equal(inventory + outstanding, fixedSupply);
      assert.equal(inventory, custodyCredit);
      return { cash, vaultUsdc, outstanding, inventory, custodyCredit, fixedSupply, lastRetirement, nonce };
    }

    const tab = await qa.page();
    const { calls } = await installWallet(tab, qa, 3, [address]);
    const writes = () => calls.filter(c => c.method === "eth_sendTransaction");
    const summary = tab.locator("summary").filter({ hasText: /^Retire shares into inventory$/ });
    const panel = summary.locator("..");
    const prepare = panel.getByRole("button", { name: "Prepare review", exact: true });
    const confirm = panel.getByRole("button", { name: "Confirm transaction", exact: true });
    const displayedBlock = tab.locator("[data-live-block]");
    try {
      await tab.route("**/api/assets?**", route => route.fulfill({ json: { assets: [], nextCursor: null } }));
      await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
      await tab.locator("#markets").getByRole("button", { name: "Open " + market.token.symbol, exact: true }).click();
      await tab.getByText("Basket, pool and revenue actions", { exact: true }).click();
      await summary.click();
      await panel.getByLabel(/Retirement budget/).fill(formatUnits(budget, quoteDecimals));
      await prepare.click();
      await expect(confirm).toBeEnabled({ timeout: 60000 });
      const review = result.review = JSON.parse(await panel.locator("pre").textContent());
      assert.equal(review.chainId, manifest.chainId);
      assert.equal(getAddress(review.from), holder);
      assert.equal(getAddress(review.to), address);
      assert.equal(BigInt(review.value), 0n);
      assert.equal(review.data, calldata);
      const reviewBlock = Number(await displayedBlock.getAttribute("data-live-block"));
      const expectedShares = await simulate(reviewBlock);
      assert(expectedShares > 0n);
      result.reviewBlock = reviewBlock;
      result.expectedShares = expectedShares;
      await panel.screenshot({ path: path.join(dir, "retirement-review.png") });
      await confirm.click();
      const status = panel.getByText(/Transaction confirmed in block/);
      await expect(status).toBeVisible({ timeout: 90000 });
      assert.equal(writes().length, 1);
      const [write] = writes();
      const [receipt, tx] = await Promise.all([app.getTransactionReceipt(write.hash), app.getTransaction(write.hash)]);
      assert.equal(receipt.status, 1);
      assert.equal(tx.from, holder);
      assert.equal(tx.to, address);
      assert.equal(tx.data, calldata);
      assert.equal(tx.value, 0n);
      assert.equal(write.calldata, calldata);
      assert.equal(write.nonce, tx.nonce);
      assert.equal(BigInt(write.chainId), tx.chainId);
      await expect(status).toContainText(receipt.hash);
      result.transactions.push({ ...write, action: "Execute treasury retirement", block: receipt.blockNumber,
        blockHash: receipt.blockHash, status: receipt.status, gasFeeWei: receipt.fee });
      const header = await app.getBlock(receipt.blockNumber);
      assert.equal(header.hash, receipt.blockHash);
      const events = receipt.logs.filter(l => l.address === address && l.topics[0] === vault.interface.getEvent("Retired").topicHash);
      assert.equal(events.length, 1);
      const [spent, acquired] = vault.interface.parseLog(events[0]).args;
      assert.equal(spent, budget);
      assert.equal(acquired, expectedShares);
      result.retired = { index: events[0].index, timestamp: header.timestamp, spent, acquired };
      const before = result.before = await state(header.number - 1);
      const after = result.after = await state(header.number);
      assert(before.cash >= 2n * budget && before.cash === retirement);
      assert(after.cash >= budget);
      assert.deepEqual(after, { ...before, cash: before.cash - budget, vaultUsdc: before.vaultUsdc - budget,
        outstanding: before.outstanding - acquired, inventory: before.inventory + acquired, custodyCredit: before.custodyCredit + acquired,
        lastRetirement: BigInt(header.timestamp), nonce: before.nonce + 1 });
      await expect(displayedBlock).toHaveAttribute("data-live-block", String(header.number), { timeout: 60000 });
      await panel.screenshot({ path: path.join(dir, "retirement-confirmed.png") });

      result.boundaries = [];
      for (const elapsed of [1799, 1800]) {
        await rpc.send("evm_setNextBlockTimestamp", [header.timestamp + elapsed]);
        await rpc.send("evm_mine", []);
        const boundary = await app.getBlock("latest");
        assert.equal(boundary.timestamp, header.timestamp + elapsed);
        assert.equal(boundary.transactions.length, 0);
        const [high, maxInput] = await guard.bounds(token, quote.target, { blockTag: boundary.number });
        assert(high > 0n && maxInput >= budget);
        const point = { elapsed, block: boundary.number, hash: boundary.hash, timestamp: boundary.timestamp, cash: after.cash,
          budget, high, maxInput, from: holder, calldata };
        result.boundaries.push(point);
        await expect(displayedBlock).toHaveAttribute("data-live-block", String(boundary.number), { timeout: 60000 });
        if (elapsed === 1799) {
          await assert.rejects(simulate(boundary.number), error => {
            point.error = { code: error.code, data: error.data, name: error.revert?.name };
            return error.code === "CALL_EXCEPTION" && error.data === vault.interface.getError("InvalidAmount").selector;
          });
          await expect(panel.getByText(/1s remaining at block/)).toBeVisible();
          await expect(prepare).toBeDisabled();
        } else {
          point.simulatedShares = await simulate(boundary.number);
          assert(point.simulatedShares > 0n && point.simulatedShares < after.outstanding);
          const repeat = await backend.prepareAction(holder, request);
          assert.equal(repeat.binding.block.hash, boundary.hash);
          assert.equal(repeat.simulation, "passed");
          assert.equal(repeat.transaction.data, calldata);
          assert.equal(repeat.preview.expectedShares, point.simulatedShares);
          await prepare.click();
          await expect(confirm).toBeEnabled({ timeout: 60000 });
          assert.deepEqual(JSON.parse(await panel.locator("pre").textContent()), review);
        }
        await panel.screenshot({ path: path.join(dir, "cooldown-" + elapsed + ".png") });
        point.walletSubmissionsSinceFirst = writes().length - 1;
        assert.equal(point.walletSubmissionsSinceFirst, 0);
        assert.deepEqual(await state(boundary.number), after);
      }
    } catch (error) {
      result.browserText = (await tab.locator("body").innerText({ timeout: 5000 }).catch(() => "")).slice(-6500);
      await tab.screenshot({ path: path.join(dir, "failure.png"), timeout: 5000 }).catch(() => {});
      throw error;
    }
  });

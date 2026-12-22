import { recordValue } from "../../helpers/assert-values.cts";
import {
  issuance,
  issuanceVault,
  issuanceState,
  assertIssuance,
} from "./native-issuance.mts";
import { emptyCatalogPage } from "./catalog-fixture.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { Contract, getAddress, parseUnits } from "ethers";
import { exactAmount } from "../../helpers/browser-amount.mts";
import { browserJournal } from "../../helpers/browser-journal.mts";
import { journalScope } from "../../../frontend/src/fusion/live/journal.ts";
import { asAddress } from "../../../frontend/src/fusion/live/units.ts";
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { erc20 } from "./market-reference.mts";

const token = getAddress(
  process.env.TEST_MARKET_TOKEN ?? "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc",
);

await forkCase(
  "X1",
  "Pause mining, Quick Buy with an existing allowance, reload the document, then mine.",
  "The original issuance appears once in activity, moves from pending to confirmed, and updates holdings at or after its receipt block.",
  async (qa) => {
    const { origin, dir, rpc, app, manifest, result } = qa;
    const tab = await qa.page();
    const vault = await issuanceVault(manifest, app, token);
    const spender = vault.target;
    const { account, calls } = await installWallet(tab, qa, 2, [spender]);
    const scope = await journalScope({ manifest, provider: rpc }, asAddress(account));
    const trader = await qa.signer(2);
    const shares = new Contract(token, erc20, app);
    const cash = new Contract(
      manifest.settlementToken,
      [
        ...erc20,
        "function allowance(address,address) view returns(uint256)",
        "function approve(address,uint256) returns(bool)",
      ],
      app,
    );
    const [symbol, decimals, quoteDecimals] = await Promise.all([
      shares.symbol(),
      shares.decimals(),
      cash.decimals(),
    ]);
    const input = parseUnits("10", quoteDecimals);
    async function balances(block: number) {
      const at = { blockTag: block };
      const [sharesRaw, settlementRaw, allowanceRaw] = await Promise.all([
        shares.balanceOf(account, at),
        cash.balanceOf(account, at),
        cash.allowance(account, spender, at),
      ]);
      return { block, sharesRaw, settlementRaw, allowanceRaw };
    }
    assert.equal(await rpc.send("anvil_getAutomine", []), true);
    const setup = await cash.connect(trader).getFunction("approve")(
      spender,
      input,
    );
    const approval = await setup.wait();
    assert.equal(approval.status, 1);
    result.transactions.push({
      action: "fixture allowance",
      hash: setup.hash,
      nonce: setup.nonce,
      from: account,
      to: cash.target,
      block: approval.blockNumber,
      blockHash: approval.blockHash,
      status: approval.status,
    });
    const evidenceBefore = (result.before = await balances(
      approval.blockNumber,
    ));
    const initialIssuance = await issuanceState(
      vault,
      evidenceBefore.block ?? approval.blockNumber,
    );
    assert.equal(evidenceBefore.allowanceRaw, input);
    assert(evidenceBefore.settlementRaw >= input);
    Object.assign(result, {
      chainId: manifest.chainId,
      account,
      token,
      symbol,
      shareDecimals: Number(decimals),
      settlement: cash.target,
      settlementDecimals: Number(quoteDecimals),
      spender,
      walletRequests: calls,
    });

    await tab.route("**/api/assets?**", emptyCatalogPage);
    const table = tab.locator("#markets");
    const buy = table.getByRole("button", {
      name: `Buy ${symbol} · 10`,
      exact: true,
    });
    const trace = tab.context().tracing;
    await trace.start({ screenshots: true, snapshots: true });
    try {
      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      await expect(buy).toBeEnabled({ timeout: 60000 });
      await rpc.send("evm_setAutomine", [false]);
      await buy.click();
      const alert = tab.getByRole("article", { name: "Quick Buy " + symbol });
      await expect(alert).toContainText("Awaiting receipt", { timeout: 60000 });
      const hash = await alert
        .getByLabel("Transaction hash", { exact: true })
        .innerText();
      const signed = calls.filter(
        (call) => call.method === "eth_sendTransaction",
      );
      assert.equal(signed.length, 1);
      assert.equal(signed[0].hash, hash);
      const tx = await app.getTransaction(hash);
      assert(
        tx &&
          tx.blockNumber === null &&
          tx.from === account &&
          tx.to === spender,
      );
      assert.equal(tx.nonce, signed[0].nonce);
      assert.equal(tx.chainId, BigInt(manifest.chainId));
      const review = issuance.decodeFunctionData("depositQuote", tx.data);
      assert.equal(review.maxQuote, input);
      assert(review.shares > 0n);
      assert.equal(await app.getTransactionReceipt(hash), null);
      const swap: {
        action: string;
        hash: string;
        nonce: number;
        from: string;
        to: string;
        signedMinimumRaw: unknown;
        status?: number;
        block?: number;
        blockHash?: string;
      } = {
        action: "Quick Buy",
        hash,
        nonce: tx.nonce,
        from: tx.from,
        to: tx.to,
        signedMinimumRaw: review.shares,
      };
      result.transactions.push(swap);
      await alert.screenshot({ path: path.join(dir, "submitted.png") });

      await tab.reload({ waitUntil: "domcontentloaded" });
      await table.getByRole("button", { name: /My holdings/i }).click();
      const activity = table.locator("p").filter({ hasText: hash });
      // The live callback presents the intent as Quick Buy. After the reload, only
      // journal recovery can settle it, using the verified depositQuote step.
      const pending = `quickBuy · ${hash} · pending`;
      const confirmed = `depositQuote · ${hash} · confirmed`;
      await expect(activity).toHaveText([pending], { timeout: 60000 });
      const pendingJournal = await browserJournal(tab, scope);
      assert.equal(pendingJournal.length, 1, "The pending issuance must have one durable operation.");
      assert.deepEqual(pendingJournal.map(entry => ({ step: entry.step, hashes: entry.hashes, status: entry.status })),
        [{ step: "depositQuote", hashes: [hash], status: "pending" }]);
      assert.equal(pendingJournal[0].account, account);
      assert.equal(pendingJournal[0].target, spender);
      result.pendingJournal = pendingJournal;
      const snapshotBlock = () =>
        activity.evaluate((p) =>
          Number(
            p.closest<HTMLElement>("[data-live-block]")!.dataset.liveBlock,
          ),
        );
      assert.equal(await snapshotBlock(), approval.blockNumber);
      assert.equal(await app.getTransactionReceipt(hash), null);
      await activity.screenshot({
        path: path.join(dir, "reloaded-pending.png"),
      });
      // Observe distinct visible states across DOM updates, including accidental duplicate rows.
      await table.evaluate((table, hash) => {
        const states: string[] = [];
        const observe = () => {
          const text = [...table.querySelectorAll<HTMLElement>("p")]
            .filter((p) => p.textContent.includes(hash))
            .map((p) => p.textContent)
            .join("\n");
          if (text !== states.at(-1)) states.push(text);
        };
        observe();
        new MutationObserver(observe).observe(table, {
          subtree: true,
          childList: true,
          characterData: true,
        });
        window.x1ActivityStates = states;
      }, hash);
      await rpc.send("evm_mine", []);
      const receipt = await app.getTransactionReceipt(hash);
      assert.equal(receipt?.status, 1);
      assert.equal(receipt.hash, hash);
      Object.assign(swap, {
        status: receipt.status,
        block: receipt.blockNumber,
        blockHash: receipt.blockHash,
      });
      const fills = await app.getLogs({
        fromBlock: approval.blockNumber + 1,
        toBlock: receipt.blockNumber,
        address: spender,
        topics: issuance.encodeFilterTopics("DepositedQuote", [account]),
      });
      assert.deepEqual(
        fills.map((log) => log.transactionHash),
        [hash],
      );
      const fill = issuance.parseLog(fills[0])!.args;
      const evidenceAfter = (result.after = await balances(
        receipt.blockNumber,
      ));
      assert.equal(
        evidenceBefore.settlementRaw - evidenceAfter.settlementRaw,
        fill.spent,
      );
      assert(fill.spent > 0n && fill.spent <= input);
      assert.equal(
        evidenceAfter.sharesRaw - evidenceBefore.sharesRaw,
        fill.shares,
      );
      assert.equal(fill.shares, review.shares);
      assertIssuance(
        initialIssuance,
        await issuanceState(vault, receipt.blockNumber),
        fill.shares,
      );
      assert.equal(
        evidenceAfter.allowanceRaw,
        evidenceBefore.allowanceRaw - input,
      );
      await expect(activity).toHaveText([confirmed], { timeout: 60000 });
      const confirmedJournal = await browserJournal(tab, scope);
      assert.equal(confirmedJournal.length, 1, "Receipt recovery must retain the original operation without duplication.");
      assert.deepEqual(confirmedJournal.map(entry => ({ id: entry.id, step: entry.step, hashes: entry.hashes, status: entry.status })),
        [{ id: pendingJournal[0].id, step: "depositQuote", hashes: [hash], status: "confirmed" }]);
      assert.deepEqual(confirmedJournal[0].mined, {
        number: receipt.blockNumber, hash: receipt.blockHash, timestamp: (await rpc.getBlock(receipt.blockNumber))!.timestamp,
      });
      result.confirmedJournal = confirmedJournal;
      const block = await snapshotBlock();
      assert(block >= receipt.blockNumber);
      const visibleBalance = await shares.balanceOf(account, {
        blockTag: block,
      });
      // Unified discovery deliberately reads positions per market. Keep the exact balance check
      // on that current detail surface after verifying the pending→confirmed journal transition.
      const activityStates = await tab.evaluate(() => window.x1ActivityStates);
      await table.getByRole("button", { name: "All", exact: true }).click();
      await table.getByRole("button", { name: "Open " + symbol, exact: true }).click();
      const holdings = tab.locator("dt").filter({ hasText: /^Your shares$/ }).locator("../dd");
      const displayedBalance = await exactAmount(holdings, symbol, Number(decimals));
      assert.equal(displayedBalance.raw, visibleBalance);
      await expect(tab.locator("[data-live-block]")).toHaveAttribute("data-live-block", String(block));
      const evidenceActual = (result.actual = {
        states: activityStates,
        block,
        holdings: await holdings.innerText(),
        visibleBalance,
        vaultFillIndex: fills[0].index,
        received: fill.shares,
      });
      assert.deepEqual(evidenceActual.states, [pending, confirmed]);
      assert.deepEqual(
        calls
          .filter((call) => /sign|send/i.test(call.method))
          .map((call) => call.hash),
        [hash],
      );
      await tab.screenshot({
        path: path.join(dir, "recovered-holdings.png"),
      });
    } catch (error) {
      await tab
        .screenshot({ path: path.join(dir, "failure.png"), timeout: 3000 })
        .catch(() => {});
      throw error;
    } finally {
      await rpc.send("evm_setAutomine", [true]);
      await trace.stop({ path: path.join(dir, "trace.zip") });
    }
  },
);

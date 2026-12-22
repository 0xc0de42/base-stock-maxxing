import type { Response } from "@playwright/test";
import { present } from "../../../scripts/lib/values.cts";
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
import { exactAmount } from "../../helpers/browser-amount.mts";
import {
  BlockTag,
  Contract,
  getAddress,
  parseUnits,
} from "ethers";
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { erc20 } from "./market-reference.mts";

const token = getAddress(
  process.env.TEST_MARKET_TOKEN ?? "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc",
);

await forkCase(
  "X3",
  "Interrupt browser receipt reads after Quick Buy broadcasts, attempt a second buy, mine, and restore receipt reads.",
  "The original hash stays visible, one transaction fills, and the UI confirms it and shows the wallet balance within 60 seconds of receipt recovery.",
  async (qa) => {
    const { origin, dir, rpc, app, manifest, result } = qa;
    const tab = await qa.page();
    const vault = await issuanceVault(manifest, app, token);
    const spender = vault.target;
    const { account, calls } = await installWallet(tab, qa, 2, [spender]);
    const signed = () => calls.filter((call) => /sign|send/i.test(call.method));
    const trader = await qa.signer(2);
    const cash = new Contract(
      manifest.settlementToken,
      [
        ...erc20,
        "function approve(address,uint256) returns(bool)",
        "function allowance(address,address) view returns(uint256)",
      ],
      rpc,
    );
    const shares = new Contract(token, erc20, rpc);
    const [symbol, decimals, cashDecimals] = await Promise.all([
      shares.symbol(),
      shares.decimals(),
      cash.decimals(),
    ]);
    const input = parseUnits("10", cashDecimals);
    async function balances(block: BlockTag | undefined) {
      const at = { blockTag: block };
      const [cashRaw, sharesRaw, allowanceRaw, nonce] = await Promise.all([
        cash.balanceOf(account, at),
        shares.balanceOf(account, at),
        cash.allowance(account, spender, at),
        rpc.getTransactionCount(account, block),
      ]);
      return { block, cashRaw, sharesRaw, allowanceRaw, nonce };
    }
    const reads: {
      at: number;
      hash?: string;
      outcome: string;
      block?: string;
    }[] = [];
    Object.assign(result, {
      account,
      chainId: manifest.chainId,
      token,
      symbol,
      shareDecimals: Number(decimals),
      settlement: cash.target,
      settlementDecimals: Number(cashDecimals),
      spender,
      walletRequests: calls,
      receiptReads: reads,
    });
    assert.equal(await rpc.send("anvil_getAutomine", []), true);
    const approval = await cash.connect(trader).getFunction("approve")(
      spender,
      input,
    );
    const setup = await approval.wait();
    assert.equal(setup.status, 1);
    result.transactions.push({
      action: "fixture allowance",
      hash: approval.hash,
      nonce: approval.nonce,
      from: account,
      to: cash.target,
      status: setup.status,
      block: setup.blockNumber,
      blockHash: setup.blockHash,
    });
    const evidenceBefore = (result.before = await balances(setup.blockNumber));
    const initialIssuance = await issuanceState(vault, setup.blockNumber);
    assert(evidenceBefore.cashRaw >= input);
    assert.equal(evidenceBefore.allowanceRaw, input);

    let interrupted = true;
    let firstMinedRead;
    // Fail only receipt reads for the actual hash returned by the wallet. Forward every other call, including batch siblings.
    await tab.route("**/api/rpc", async (route) => {
      const payload = route.request().postDataJSON();
      const batch = Array.isArray(payload);
      const requests = batch ? payload : [payload];
      const hash = signed()[0]?.hash;
      const matches = requests.filter(
        (call) =>
          hash &&
          call.method === "eth_getTransactionReceipt" &&
          call.params[0] === hash,
      );
      if (!matches.length) return route.continue();
      const fail = interrupted;
      const forward = requests.filter(
        (call) => !fail || !matches.includes(call),
      );
      let responses: {
        id: unknown;
        jsonrpc?: string;
        result?: { blockNumber?: string };
        error?: unknown;
      }[] = [];
      if (forward.length) {
        const upstream = await route.fetch({
          postData: batch ? forward : forward[0],
        });
        assert(upstream.ok(), "App RPC failed for forwarded reads");
        const body = await upstream.json();
        responses = batch ? body : [body];
      }
      for (const call of matches) {
        if (fail)
          responses.push({
            jsonrpc: "2.0",
            id: call.id,
            error: { code: -32000, message: "Temporary receipt read failure" },
          });
        const mined = responses.find(
          (response) => response.id === call.id,
        )?.result;
        const at = Date.now();
        reads.push({
          at,
          hash,
          outcome: fail ? "interrupted" : mined ? "mined" : "pending",
          block: mined?.blockNumber,
        });
        if (mined) firstMinedRead ??= at;
      }
      await route.fulfill({ json: batch ? responses : responses[0] });
    });
    await tab.route("**/api/assets?**", emptyCatalogPage);
    const trace = tab.context().tracing;
    await trace.start({ screenshots: true, snapshots: true });
    try {
      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      const table = tab.locator("#markets");
      const buy = table.getByRole("button", {
        name: `Buy ${symbol} · 10`,
        exact: true,
      });
      await expect(buy).toBeEnabled({ timeout: 60000 });
      await rpc.send("evm_setAutomine", [false]);
      await buy.click();
      await expect
        .poll(() => reads.filter((r) => r.outcome === "interrupted").length, {
          timeout: 60000,
        })
        .toBeGreaterThan(0);
      const [request] = signed();
      const hash = request.hash;
      const alert = tab.getByRole("article", {
        name: "Quick Buy " + symbol,
        exact: true,
      });
      const hashField = alert.getByLabel("Transaction hash", { exact: true });
      await expect(hashField).toHaveText(present(hash));
      await expect(alert).toContainText(
        /awaiting receipt|receipt unavailable/i,
      );
      const tx = await rpc.getTransaction(present(hash));
      assert(
        tx &&
          tx.blockNumber === null &&
          tx.from === account &&
          tx.to === spender &&
          tx.value === 0n,
      );
      assert.equal(tx.nonce, evidenceBefore.nonce);
      assert.equal(tx.nonce, request.nonce);
      assert.equal(tx.chainId, BigInt(manifest.chainId));
      const review = issuance.decodeFunctionData("depositQuote", tx.data);
      assert.equal(review.maxQuote, input);
      assert(review.shares > 0n);
      const swap: {
        action: string;
        hash: string | undefined;
        nonce: number;
        from: string;
        to: string;
        signedMinimumRaw: unknown;
        block?: number;
        blockHash?: string;
        status?: number;
      } = {
        action: "Quick Buy",
        hash,
        nonce: tx.nonce,
        from: tx.from,
        to: tx.to,
        signedMinimumRaw: review.shares,
      };
      result.transactions.push(swap);
      assert.equal(await rpc.getTransactionReceipt(present(hash)), null);
      const evidenceRetry = (result.retry = {
        buttonDisabled: await buy.isDisabled(),
        alert: await alert.innerText(),
        at: Date.now(),
      });
      // A real pointer click tests the native disabled control as well as deployments that guard the action in its handler.
      await buy.click({ force: true });
      assert.equal(
        await rpc.getTransactionCount(account, "pending"),
        tx.nonce + 1,
      );
      await expect(hashField).toHaveText(present(hash));
      await alert.screenshot({ path: path.join(dir, "interrupted.png") });
      await rpc.send("evm_setNextBlockTimestamp", [
        (await rpc.getBlock(setup.blockNumber))!.timestamp + 1,
      ]);
      await rpc.send("evm_mine", []);
      const receipt = await rpc.getTransactionReceipt(present(hash));
      assert.equal(receipt?.status, 1);
      assert.equal(receipt.hash, hash);
      assert.equal(receipt.from, account);
      assert.equal(receipt.to, spender);
      assert.equal(
        (await app.getTransactionReceipt(present(hash)))?.blockHash,
        receipt.blockHash,
      );
      Object.assign(swap, {
        block: receipt.blockNumber,
        blockHash: receipt.blockHash,
        status: receipt.status,
      });
      const minedAt = Date.now();
      await expect
        .poll(
          () =>
            reads.some(
              (read) => read.outcome === "interrupted" && read.at >= minedAt,
            ),
          { timeout: 60000 },
        )
        .toBe(true);
      await expect(alert).toContainText(
        /awaiting receipt|receipt unavailable/i,
      );
      assert.deepEqual(
        signed().map((call) => call.hash),
        [hash],
      );
      interrupted = false;
      const restored = Date.now();
      result.restoredAt = restored;
      // Measure a single end-to-end deadline including the first poll and the render of holdings.
      const timeLeft = () => Math.max(1, restored + 60000 - Date.now());
      await expect(alert).toContainText("Confirmed", { timeout: timeLeft() });
      await expect(hashField).toHaveText(present(hash), {
        timeout: timeLeft(),
      });
      const confirmed = Date.now();
      await table
        .getByRole("button", { name: /My holdings/i })
        .click({ timeout: timeLeft() });
      const activity = table.locator("p").filter({ hasText: hash });
      await expect(activity).toHaveText([`depositQuote · ${hash} · confirmed`], {
        timeout: timeLeft(),
      });
      const activityText = await activity.innerText();
      await table.getByRole("button", { name: "All", exact: true }).click({ timeout: timeLeft() });
      await table.getByRole("button", { name: "Open " + symbol, exact: true }).click({ timeout: timeLeft() });
      const liveBlock = () =>
        tab.locator("[data-live-block]").evaluate((el) =>
          Number((el as HTMLElement).dataset.liveBlock),
        );
      await expect
        .poll(liveBlock, { timeout: timeLeft() })
        .toBeGreaterThanOrEqual(receipt.blockNumber);
      const displayedBlock = await liveBlock();
      const balance = await shares.balanceOf(account, {
        blockTag: displayedBlock,
      });
      const holdings = tab.locator("dt").filter({ hasText: /^Your shares$/ }).locator("../dd");
      const displayedBalance = await exactAmount(holdings, symbol, Number(decimals));
      assert.equal(displayedBalance.raw, balance);
      const resolved = Date.now();
      assert(
        firstMinedRead! >= restored &&
          confirmed >= firstMinedRead! &&
          resolved - restored <= 60000,
      );
      const logs = await rpc.getLogs({
        address: spender,
        fromBlock: setup.blockNumber + 1,
        toBlock: displayedBlock,
        topics: issuance.encodeFilterTopics("DepositedQuote", [account]),
      });
      assert.deepEqual(
        logs.map((log) => log.transactionHash),
        [hash],
      );
      const fill = issuance.parseLog(logs[0])!.args;
      const evidenceAfter = (result.after = await balances(displayedBlock));
      assert.equal(evidenceAfter.nonce, evidenceBefore.nonce + 1);
      assert.equal(evidenceBefore.cashRaw - evidenceAfter.cashRaw, fill.spent);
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
      assert.deepEqual(
        signed().map((call) => call.hash),
        [hash],
      );
      const evidenceActual = (result.actual = {
        minedAt,
        firstMinedRead,
        confirmedFromMinedReadMs: confirmed - firstMinedRead!,
        holdingsFromMinedReadMs: resolved - firstMinedRead!,
        holdingsFromRestoreMs: resolved - restored,
        displayedBlock,
        displayBalanceRaw: balance,
        holdings: await holdings.innerText(),
        activity: activityText,
        fillLogIndex: logs[0].index,
        receivedRaw: fill.shares,
        walletSubmissions: signed().length,
      });
      await tab.screenshot({
        path: path.join(dir, "recovered-holdings.png"),
      });
    } catch (error) {
      await tab
        .screenshot({ path: path.join(dir, "failure.png"), timeout: 4000 })
        .catch(() => {});
      throw error;
    } finally {
      await rpc.send("evm_setAutomine", [true]);
      await trace.stop({ path: path.join(dir, "trace.zip") });
    }
  },
);

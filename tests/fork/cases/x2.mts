import { activityKey } from "../../../frontend/src/fusion/live/activity.ts";
import { journalScope } from "../../../frontend/src/fusion/live/journal.ts";
import { asAddress } from "../../../frontend/src/fusion/live/units.ts";
import { present } from "../../../scripts/lib/values.cts";
import { recordValue, arrayValue } from "../../helpers/assert-values.cts";
import {
  issuance,
  issuanceVault,
  issuanceState,
  assertIssuance,
} from "./native-issuance.mts";
import { emptyCatalogPage } from "./catalog-fixture.cts";
import assert from "node:assert/strict";
import { parseDisplayedAmount } from "../../helpers/browser-amount.mts";
import { browserJournal } from "../../helpers/browser-journal.mts";
import path from "node:path";
import { expect, Page } from "@playwright/test";
import {
  BlockTag,
  Contract,
  formatUnits,
  getAddress,
  parseUnits,
  toQuantity,
  TransactionResponse,
} from "ethers";
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { erc20 } from "./market-reference.mts";

const token = getAddress(
  process.env.TEST_MARKET_TOKEN ?? "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc",
);

function describe(tx: TransactionResponse | null) {
  return {
    hash: tx!.hash,
    nonce: tx!.nonce,
    from: tx!.from,
    to: tx!.to,
    data: tx!.data,
    value: tx!.value,
    chainId: tx!.chainId,
    gasLimit: tx!.gasLimit,
    gasPrice: tx!.gasPrice,
    maxFeePerGas: tx!.maxFeePerGas,
    maxPriorityFeePerGas: tx!.maxPriorityFeePerGas,
  };
}

await forkCase(
  "X2",
  "Replace a pending browser Quick Buy with a higher-fee call of the same nonce. Repeat with a wallet cancellation.",
  "The equivalent issuance fills once. The cancellation spends no USDC and fills zero times. Both activities retain both hashes after reload.",
  async (qa) => {
    const { origin, dir, rpc, app, manifest, result } = qa;
    const trader = await qa.signer(2),
      account = trader.address;
    const vault = await issuanceVault(manifest, app, token);
    const spender = vault.target;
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
    const amountIn = parseUnits("10", cashDecimals);
    const scope = await journalScope({ manifest, provider: rpc }, asAddress(account));
    const key = activityKey(scope);
    const activity = (tab: Page) =>
      tab.evaluate(
        (key: string) =>
          JSON.parse(localStorage.getItem(key) || "{}").transactions ?? [],
        key,
      );
    async function balances(blockTag: BlockTag | undefined) {
      const [cashRaw, sharesRaw, allowanceRaw, nonce] = await Promise.all([
        cash.balanceOf(account, { blockTag }),
        shares.balanceOf(account, { blockTag }),
        cash.allowance(account, spender, { blockTag }),
        rpc.getTransactionCount(account, blockTag),
      ]);
      return { cashRaw, sharesRaw, allowanceRaw, nonce };
    }
    Object.assign(result, {
      account,
      chainId: manifest.chainId,
      token,
      symbol,
      tokenDecimals: Number(decimals),
      settlement: cash.target,
      settlementDecimals: Number(cashDecimals),
      spender,
      variants: [],
    });
    assert.equal(await rpc.send("anvil_getAutomine", []), true);
    const setup = await cash.connect(trader).getFunction("approve")(
      spender,
      amountIn,
    );
    const approval = await setup.wait();
    assert.equal(approval.status, 1);
    result.transactions.push({
      action: "fixture allowance",
      ...describe(setup),
      block: approval.blockNumber,
      status: approval.status,
      blockHash: approval.blockHash,
    });
    const evidenceBefore = (result.before = await balances(
      approval.blockNumber,
    ));
    const initialIssuance = await issuanceState(vault, approval.blockNumber);
    assert.equal(evidenceBefore.allowanceRaw, amountIn);
    assert(evidenceBefore.cashRaw >= amountIn);
    for (const variant of ["equivalent", "cancellation"]) {
      const equivalent = variant === "equivalent";
      const tab = await qa.page();
      const context = tab.context();
      const { calls } = await installWallet(tab, qa, 2, [spender]);
      const leg: {
        variant: string;
        status: string;
        walletRequests: import("./browser-wallet.mts").WalletCall[];
        original?: {
          signedMinimumRaw: unknown;
          hash: string;
          nonce: number;
          from: string;
          to: string | null;
          data: string;
          value: bigint;
          chainId: bigint;
          gasLimit: bigint;
          gasPrice: bigint;
          maxFeePerGas: bigint | null;
          maxPriorityFeePerGas: bigint | null;
        };
        pendingActivity?: unknown;
        pendingJournal?: unknown;
        confirmedJournal?: unknown;
        replacement?: {
          hash: string;
          nonce: number;
          from: string;
          to: string | null;
          data: string;
          value: bigint;
          chainId: bigint;
          gasLimit: bigint;
          gasPrice: bigint;
          maxFeePerGas: bigint | null;
          maxPriorityFeePerGas: bigint | null;
        };
        fills?: {
          hash: string;
          index: number;
          spentRaw: unknown;
          receivedRaw: unknown;
        }[];
        after?: {
          cashRaw: bigint;
          sharesRaw: bigint;
          allowanceRaw: bigint;
          nonce: number;
        };
        feedback?: string;
        activity?: unknown;
        activityText?: string;
      } = { variant, status: "failed", walletRequests: calls };
      arrayValue(recordValue(result).variants).push(leg);
      const snapshot = await rpc.send("evm_snapshot", []);
      await context.tracing.start({ screenshots: true, snapshots: true });
      try {
        assert.equal((await rpc.getBlock("latest"))!.hash, approval.blockHash);
        await tab.route("**/api/assets?**", emptyCatalogPage);
        await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
        const table = tab.locator("#markets");
        const buy = table.getByRole("button", {
          name: `Buy ${symbol} · 10`,
          exact: true,
        });
        await expect(buy).toBeEnabled({ timeout: 60000 });
        await rpc.send("evm_setAutomine", [false]);
        await buy.click();
        const alert = tab.getByRole("article", {
          name: `Quick Buy ${symbol}`,
          exact: true,
        });
        await expect(alert).toContainText("Awaiting receipt", {
          timeout: 60000,
        });
        const hash = await alert
          .getByLabel("Transaction hash", { exact: true })
          .innerText();
        const original = await rpc.getTransaction(hash);
        assert(
          original &&
            original.blockNumber === null &&
            original.from === account &&
            original.to === spender,
        );
        assert.equal(original.nonce, evidenceBefore.nonce);
        assert.equal(original.value, 0n);
        assert.equal(original.chainId, BigInt(manifest.chainId));
        const review = issuance.decodeFunctionData(
          "depositQuote",
          original.data,
        );
        assert.equal(review.maxQuote, amountIn);
        assert(review.shares > 0n);
        leg.original = {
          ...describe(original),
          signedMinimumRaw: review.shares,
        };
        leg.pendingActivity = await activity(tab);
        assert.deepEqual(
          arrayValue(leg.pendingActivity).map((tx) => [
            recordValue(tx).kind,
            recordValue(tx).hash,
            recordValue(tx).status,
          ]),
          [["quickBuy", hash, "pending"]],
        );
        const pendingJournal = await browserJournal(tab, scope);
        assert.equal(pendingJournal.length, 1, "The pending buy must have one durable operation.");
        assert.deepEqual(pendingJournal.map(entry => ({ step: entry.step, hashes: entry.hashes, status: entry.status })),
          [{ step: "depositQuote", hashes: [hash], status: "pending" }]);
        assert.equal(pendingJournal[0].account, account);
        assert.equal(pendingJournal[0].target, spender);
        leg.pendingJournal = pendingJournal;

        // The replacement is a separate action in the wallet, independent of the app.
        const bump = (price: bigint) => toQuantity(price * 2n + 1n);
        const fees =
          original.maxFeePerGas == null
            ? { gasPrice: bump(original.gasPrice) }
            : {
                maxFeePerGas: bump(original.maxFeePerGas),
                maxPriorityFeePerGas: bump(
                  present(original.maxPriorityFeePerGas),
                ),
              };
        // A forked wallet may have delegated code, so its empty self-transfer needs a gas estimate.
        const gas = equivalent
          ? original.gasLimit
          : await rpc.estimateGas({ from: account, to: account, value: 0n });
        const replacementHash = await rpc.send("eth_sendTransaction", [
          {
            from: account,
            nonce: toQuantity(original.nonce),
            to: equivalent ? spender : account,
            data: equivalent ? original.data : "0x",
            value: toQuantity(original.value),
            gas: toQuantity(gas),
            ...fees,
          },
        ]);
        const replacement = await rpc.getTransaction(replacementHash);
        leg.replacement = describe(replacement);
        assert.notEqual(hash, replacementHash);
        assert.equal(replacement!.blockNumber, null);
        assert.equal(replacement!.from, account);
        assert.equal(replacement!.chainId, original.chainId);
        assert.equal(replacement!.nonce, original.nonce);
        assert.equal(replacement!.to, equivalent ? original.to : account);
        assert.equal(replacement!.data, equivalent ? original.data : "0x");
        assert.equal(replacement!.value, 0n);
        if (original.maxFeePerGas == null)
          assert(replacement!.gasPrice > original.gasPrice);
        else
          assert(
            replacement!.maxFeePerGas! > original.maxFeePerGas &&
              replacement!.maxPriorityFeePerGas! >
                original.maxPriorityFeePerGas!,
          );
        await rpc.send("evm_setNextBlockTimestamp", [
          (await rpc.getBlock(approval.blockNumber))!.timestamp + 1,
        ]);
        await rpc.send("evm_mine", []);
        const receipt = await rpc.getTransactionReceipt(replacementHash);
        assert.equal(receipt?.status, 1);
        assert.equal(receipt.hash, replacementHash);
        assert.equal(receipt.from, account);
        assert.equal(receipt.to, replacement!.to);
        assert.equal(
          (await app.getTransactionReceipt(replacementHash))?.blockHash,
          receipt.blockHash,
        );
        assert.equal(await rpc.getTransactionReceipt(hash), null);
        Object.assign(leg.original, { receipt: null });
        Object.assign(leg.replacement, {
          block: receipt.blockNumber,
          blockHash: receipt.blockHash,
          status: receipt.status,
        });
        const logs = await rpc.getLogs({
          address: spender,
          fromBlock: approval.blockNumber + 1,
          toBlock: receipt.blockNumber,
          topics: issuance.encodeFilterTopics("DepositedQuote", [account]),
        });
        leg.fills = logs.map((log) => ({
          hash: log.transactionHash,
          index: log.index,
          spentRaw: issuance.parseLog(log)!.args.spent,
          receivedRaw: issuance.parseLog(log)!.args.shares,
        }));
        assert.deepEqual(
          logs.map((log) => log.transactionHash),
          equivalent ? [replacementHash] : [],
        );
        leg.after = await balances(receipt.blockNumber);
        assert.equal(leg.after.nonce, evidenceBefore.nonce + 1);
        const spent = evidenceBefore.cashRaw - leg.after.cashRaw;
        const received = leg.after.sharesRaw - evidenceBefore.sharesRaw;
        assert(equivalent ? spent > 0n && spent <= amountIn : spent === 0n);
        assert.equal(
          leg.after.allowanceRaw,
          evidenceBefore.allowanceRaw - (equivalent ? amountIn : 0n),
        );
        if (equivalent) {
          assert.equal(leg.fills[0].spentRaw, spent);
          assert.equal(leg.fills[0].receivedRaw, received);
          assert.equal(received, review.shares);
          assertIssuance(
            initialIssuance,
            await issuanceState(vault, receipt.blockNumber),
            received,
          );
        } else assert.equal(received, 0n);

        const status = equivalent ? "confirmed" : "cancelled";
        // The app watches new blocks for nonce replacements. Advance the fork like a live chain.
        await rpc.send("evm_setIntervalMining", [2]);
        await expect(alert).toContainText(
          equivalent ? "Confirmed" : "Cancelled",
          { timeout: 60000 },
        );
        await rpc.send("evm_setAutomine", [true]);
        await expect(
          alert.getByLabel("Transaction hash", { exact: true }),
        ).toHaveText(replacementHash);
        await expect(alert).toContainText("Original hash " + hash);
        const row = buy.locator("xpath=ancestor::li");
        const feedback = row.getByRole(equivalent ? "status" : "alert");
        await expect(feedback).toContainText(
          equivalent
            ? `Confirmed in block ${receipt.blockNumber}`
            : /cancelled/i,
        );
        leg.feedback = await feedback.innerText();
        if (equivalent) {
          const visible = /^Issued (.+?) · /.exec(leg.feedback);
          assert(visible, leg.feedback);
          assert.equal(parseDisplayedAmount(`${formatUnits(received, decimals)} ${symbol}`,
            visible[1], symbol, Number(decimals)), received);
        }
        await alert.screenshot({
          path: path.join(dir, variant + "-alert.png"),
        });
        await tab.reload({ waitUntil: "domcontentloaded" });
        await table.getByRole("button", { name: /My holdings/i }).click();
        leg.activity = await activity(tab);
        // This document's successful live callback already presented the terminal
        // Quick Buy. Reload preserves that label; the durable journal records calldata.
        assert.deepEqual(
          arrayValue(leg.activity).map((tx) => [
            recordValue(tx).kind,
            recordValue(tx).hash,
            recordValue(tx).replacedHash,
            recordValue(tx).status,
          ]),
          [["quickBuy", replacementHash, hash, status]],
        );
        const confirmedJournal = await browserJournal(tab, scope);
        assert.equal(confirmedJournal.length, 1, "Replacement must update one operation without duplicating it.");
        assert.deepEqual(confirmedJournal.map(entry => ({ id: entry.id, step: entry.step, hashes: entry.hashes, status: entry.status })),
          [{ id: pendingJournal[0].id, step: "depositQuote", hashes: [hash, replacementHash], status }]);
        assert.deepEqual(confirmedJournal[0].mined, {
          number: receipt.blockNumber, hash: receipt.blockHash, timestamp: (await rpc.getBlock(receipt.blockNumber))!.timestamp,
        });
        leg.confirmedJournal = confirmedJournal;
        const entry = table.locator("p").filter({ hasText: replacementHash });
        await expect(entry).toHaveCount(1);
        await expect(entry).toContainText(hash);
        await expect(entry).toContainText(status);
        leg.activityText = await entry.innerText();
        assert.deepEqual(
          calls.filter((x) => /sign|send/i.test(x.method)).map((x) => x.hash),
          [hash],
        );
        await entry.screenshot({
          path: path.join(dir, variant + "-activity.png"),
        });
        leg.status = "passed";
      } catch (error) {
        await tab
          .screenshot({
            path: path.join(dir, variant + "-failure.png"),
            timeout: 5000,
          })
          .catch(() => {});
        throw error;
      } finally {
        await rpc.send("evm_setAutomine", [true]);
        try {
          await context.tracing.stop({
            path: path.join(dir, variant + "-trace.zip"),
          });
        } finally {
          await context.close();
          assert.equal(await rpc.send("evm_revert", [snapshot]), true);
        }
      }
    }
  },
);

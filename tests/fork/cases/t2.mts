import { observeAssetRows } from "../../helpers/asset-observation.mts";
import { present } from "../../../scripts/lib/values.cts";
import {
  recordValue,
  arrayValue,
  stringValue,
} from "../../helpers/assert-values.cts";
import type { WalletRequest } from "../../helpers/browser-globals.js";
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
import { Addressable, Contract, getAddress, parseUnits } from "ethers";
import { forkCase } from "./fixture.mts";

const erc20 = [
  "function balanceOf(address) view returns(uint256)",
  "function decimals() view returns(uint8)",
  "function symbol() view returns(string)",
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
];
const token = getAddress(
  process.env.TEST_MARKET_TOKEN ?? "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc",
);

await forkCase(
  "T2",
  "Approve 25 USDC, then Quick Buy the registered market for 10 USDC.",
  "One issuance signature enforces a 10 USDC cap, refunds unused cash, leaves 15 USDC approved and delivers the exact displayed shares.",
  async ({ origin, dir, rpc, app, manifest, result, signer, page }) => {
    const trader = await signer(2),
      account = trader.address;
    const vault = await issuanceVault(manifest, app, token);
    const spender = vault.target;
    const shares = new Contract(token, erc20, app);
    const cash = new Contract(manifest.settlementToken, erc20, app);
    const [symbol, decimals, cashDecimals] = await Promise.all([
      shares.symbol(),
      shares.decimals(),
      cash.decimals(),
    ]);
    assert.equal(cashDecimals, 6n);
    const spend = parseUnits("10", cashDecimals),
      approved = parseUnits("25", cashDecimals);
    Object.assign(result, {
      account,
      token,
      symbol,
      tokenDecimals: Number(decimals),
      settlement: cash.target,
      settlementDecimals: Number(cashDecimals),
      spender,
      chainId: manifest.chainId,
      walletRequests: [],
    });

    async function balances(block: number) {
      const at = { blockTag: block };
      const [settlementRaw, sharesRaw, allowanceRaw] = await Promise.all([
        cash.balanceOf(account, at),
        shares.balanceOf(account, at),
        cash.allowance(account, spender, at),
      ]);
      return { block, settlementRaw, sharesRaw, allowanceRaw };
    }

    const setup = await cash.connect(trader).getFunction("approve")(
      spender,
      approved,
    );
    const approval = await setup.wait();
    assert.equal(approval.status, 1);
    result.transactions.push({
      action: "fixture approval",
      hash: setup.hash,
      from: setup.from,
      to: setup.to,
      nonce: setup.nonce,
      status: approval.status,
      block: approval.blockNumber,
      blockHash: approval.blockHash,
    });
    const evidenceBefore = (result.before = await balances(
      approval.blockNumber,
    ));
    const initialIssuance = await issuanceState(vault, approval.blockNumber);
    assert.equal(evidenceBefore.allowanceRaw, approved);
    assert(evidenceBefore.settlementRaw >= spend);

    const tab = await page();
    const observedAssets = observeAssetRows(tab);
    const buy = tab
      .locator("#markets")
      .getByRole("button", { name: `Buy ${symbol} · 10`, exact: true });
    const row = buy.locator("xpath=ancestor::li");
    let connected = false;
    // Supply registry markets only. The browser obtains their quotes and state through the live app RPC.
    await tab.route("**/api/assets?**", emptyCatalogPage);
    await tab.exposeFunction(
      "t2Wallet",
      async ({ method, params = [] }: WalletRequest) => {
        arrayValue(recordValue(result).walletRequests).push(method);
        if (method === "eth_accounts") return connected ? [account] : [];
        if (method === "eth_requestAccounts") {
          connected = true;
          return [account];
        }
        if (method === "eth_sendTransaction") {
          const [tx] = params;
          assert(connected);
          assert.equal(getAddress(stringValue(recordValue(tx).from)), account);
          assert.equal(getAddress(stringValue(recordValue(tx).to)), spender);
          assert.equal(BigInt(stringValue(recordValue(tx).value ?? "0x0")), 0n);
          const [minimum, input] = issuance.decodeFunctionData(
            "depositQuote",
            stringValue(recordValue(tx).data),
          );
          assert.equal(input, spend);
          // Leave the wallet prompt open while reading exactly what the buyer sees.
          const feedback = row.getByRole("status");
          await expect(feedback).toContainText(
            "Confirm the purchase in your wallet. Minimum received:",
          );
          const text = await feedback.innerText();
          const matched = text.match(
            /Minimum received: ([\d.]+) ([^ ]+)\. Route:/,
          );
          assert.equal(matched?.[2], symbol, text);
          const reviewed = parseUnits(matched![1], decimals);
          assert(reviewed > 0n);
          assert.equal(minimum, reviewed);
          const evidenceReview = (result.review = {
            text,
            reviewedMinimumRaw: reviewed,
            signedMinimumRaw: minimum,
          });
          await row.screenshot({ path: path.join(dir, "review.png") });
          const hash = await rpc.send(method, params);
          result.transactions.push({
            action: "Quick Buy",
            method,
            from: account,
            to: spender,
            hash,
            data: recordValue(tx).data,
          });
          return hash;
        }
        assert(
          /^eth_(?:chainId|blockNumber|get\w+|estimateGas|call|feeHistory|gasPrice|maxPriorityFeePerGas)$/.test(
            method,
          ),
          method,
        );
        return rpc.send(method, params);
      },
    );
    await tab.addInitScript(() => {
      window.ethereum = { request: (args) => window.t2Wallet(args) };
    });
    try {
      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      await buy.click();
      const feedback = row.getByRole("status");
      await expect(feedback).toContainText(/Issued .*Confirmed in block/, {
        timeout: 90000,
      });
      const signing = arrayValue(recordValue(result).walletRequests).filter(
        (method) => /sign|send/i.test(stringValue(method)),
      );
      assert.deepEqual(signing, ["eth_sendTransaction"]);
      const swap = result.transactions[1];
      const [receipt, tx] = await Promise.all([
        app.getTransactionReceipt(stringValue(recordValue(swap).hash)),
        app.getTransaction(stringValue(recordValue(swap).hash)),
      ]);
      assert.equal(receipt?.status, 1);
      assert.equal(tx!.from, account);
      assert.equal(tx!.to, spender);
      assert.equal(tx!.data, recordValue(swap).data);
      assert.equal(tx!.chainId, BigInt(manifest.chainId));
      Object.assign(recordValue(swap), {
        status: receipt.status,
        block: receipt.blockNumber,
        blockHash: receipt.blockHash,
        nonce: tx!.nonce,
        chainId: Number(tx!.chainId),
      });
      const fills = receipt.logs.filter(
        (log: { address: string | Addressable; topics: readonly string[] }) =>
          log.address === spender &&
          log.topics[0] === issuance.getEvent("DepositedQuote")!.topicHash,
      );
      assert.equal(fills.length, 1);
      const fill = issuance.parseLog(fills[0])!.args;
      assert.equal(fill.holder, account);
      const evidenceAfter = (result.after = await balances(
        receipt.blockNumber,
      ));
      const spent = evidenceBefore.settlementRaw - evidenceAfter.settlementRaw;
      const received = evidenceAfter.sharesRaw - evidenceBefore.sharesRaw;
      assert(spent > 0n && spent <= spend);
      assert.equal(fill.spent, spent);
      assert.equal(
        evidenceAfter.allowanceRaw,
        evidenceBefore.allowanceRaw - spend,
      );
      assert.equal(fill.shares, received);
      assert.equal(
        received,
        recordValue(recordValue(result).review).reviewedMinimumRaw,
      );
      assertIssuance(
        initialIssuance,
        await issuanceState(vault, receipt.blockNumber),
        received,
      );
      await expect(feedback).toContainText(
        `Confirmed in block ${receipt.blockNumber}`,
      );
      const visibleMarket = await observedAssets.market(row, token, receipt.blockNumber, rpc);
      const evidenceActual = (result.actual = {
        signing,
        spentRaw: spent,
        receivedRaw: received,
        fillIndex: fills[0].index,
        rowBlock: visibleMarket.block.number,
        feedback: await feedback.innerText(),
      });
      await row.screenshot({ path: path.join(dir, "confirmed.png") });
    } catch (error) {
      const evidenceFeedback = (result.feedback = await row
        .getByRole("status")
        .allTextContents());
      await tab
        .screenshot({ path: path.join(dir, "failure.png"), timeout: 5000 })
        .catch(() => {});
      throw error;
    }
  },
);

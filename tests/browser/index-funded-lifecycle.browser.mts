import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect as baseExpect, type Page } from "@playwright/test";
import { Contract, Interface, JsonRpcProvider, getAddress } from "ethers";
import { arrayValue, bigintValue, recordValue, stringValue } from "../helpers/assert-values.cts";
import { registeredMarket } from "../helpers/registered-market.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { transactionEnvelope } from "../helpers/wallet-request.cts";
import type { WalletRequest } from "../helpers/browser-globals.js";

/** Funded UI assertions run under a nested Anvil snapshot owned by this fixture. */
export async function runFundedIndexLifecycle(options: {
  origin: string; endpoint: string; dir: string; vault: string; symbol: string; factory: string;
}): Promise<void> {
  const { origin, endpoint, dir, symbol } = options;
  for (const url of [origin, endpoint]) assert.equal(new URL(url).hostname, "127.0.0.1");
  await mkdir(dir, { recursive: true });
  const rpc = new JsonRpcProvider(endpoint, undefined, { cacheTimeout: -1 });
  const browser = await chromium.launch();
  const expect = baseExpect.configure({ timeout: 120000 });
  const submissions: Array<ReturnType<typeof transactionEnvelope> & { hash: string }> = [];
  const evidence: Record<string, unknown> = { status: "failed", submissions };
  const pageErrors: string[] = [];
  const walletMethods: string[] = [];
  evidence.walletMethods = walletMethods;
  const buys: unknown[] = [];
  let page: Page | undefined;
  let snapshot: unknown;
  const vaultAddress = getAddress(options.vault);
  const va = new Interface([
    "function depositQuote(uint256 shares,uint256 maxQuote,uint256 deadline) returns(uint256)",
    "function redeemQuote(uint256 shares,uint256 minQuote,uint256 deadline) returns(uint256)",
    "function totalSupply() view returns(uint256)", "function balanceOf(address) view returns(uint256)",
    "function collateralBalance(address) view returns(uint256)", "function constituents() view returns(address[])",
    "event Deposited(address indexed holder,uint256 shares,uint256 spentQuote,uint256[] amounts)",
    "event Redeemed(address indexed holder,uint256 shares,uint256 receivedQuote,uint256[] amounts)",
  ]);
  const erc = new Interface(["function balanceOf(address) view returns(uint256)", "function allowance(address,address) view returns(uint256)", "function approve(address,uint256) returns(bool)"]);
  try {
    assert.equal((await rpc.getNetwork()).chainId, 31337n);
    const config = recordValue(await (await fetch(new URL("/api/config", origin))).json());
    const manifest = recordValue(config.indexDeployment ?? config.manifest);
    const factory = stringValue(recordValue(manifest.contracts).factory);
    assert.equal(getAddress(factory), getAddress(options.factory));
    assert.notEqual(await rpc.getCode(factory), "0x");
    snapshot = await rpc.send("evm_snapshot", []);
    await rpc.send("evm_mine", []);
    const account = getAddress(stringValue(arrayValue(await rpc.send("eth_accounts", []))[3]));
    const vault = new Contract(vaultAddress, va, rpc);
    const cashAddress = getAddress(stringValue(manifest.settlementToken));
    const cash = new Contract(cashAddress, erc, rpc);
    const assets = arrayValue(await vault.constituents()).map(value => getAddress(stringValue(value)));
    const balances = async () => ({
      cash: bigintValue(await cash.balanceOf(account)), shares: bigintValue(await vault.balanceOf(account)),
      supply: bigintValue(await vault.totalSupply()),
      backing: await Promise.all(assets.map(async asset => bigintValue(await vault.collateralBalance(asset)))),
    });
    page = await browserPage(browser.newPage({ viewport: { width: 1440, height: 1100 } }));
    page.setDefaultTimeout(120000);
    page.on("pageerror", error => pageErrors.push(error.message));
    let connected = false;
    await page.exposeFunction("originalWallet", async ({ method, params = [] }: WalletRequest) => {
      walletMethods.push(method);
      if (method === "eth_accounts") return connected ? [account] : [];
      if (method === "eth_requestAccounts") { connected = true; return [account]; }
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_sendTransaction") {
        const tx = transactionEnvelope(params[0]);
        assert([cashAddress, vaultAddress].includes(getAddress(tx.to)));
        const hash = stringValue(await rpc.send(method, params));
        submissions.push({ ...tx, hash });
        return hash;
      }
      return rpc.send(method, params);
    });
    await page.addInitScript(() => {
      window.ethereum = { request: args => window.originalWallet(args), on: () => {}, removeListener: () => {} };
    });
    console.log("Funded lifecycle: opening discovery");
    await page.goto(origin);
    await page.locator("[data-live-block]").waitFor();
    await page.getByRole("button", { name: "Connect wallet", exact: true }).first().click();
    await expect(page.getByRole("button", { name: `${account.slice(0, 6)}…${account.slice(-4)}`, exact: true })).toBeVisible();
    await page.getByRole("button", { name: /Quick buy\s*10 USDC/i }).first().click();
    const settings = page.getByRole("dialog", { name: "Quick buy", exact: true });
    await settings.getByRole("button", { name: "100", exact: true }).click();
    await settings.getByRole("button", { name: "1%", exact: true }).click();
    await page.getByRole("button", { name: /Quick buy\s*100 USDC/i }).first().click();
    const row = await registeredMarket(page, vaultAddress, symbol);
    const buy = row.getByRole("button", { name: `Buy ${symbol} · 100`, exact: true });
    for (let number = 1; number <= 2; number++) {
      const before = await balances(), start = submissions.length;
      await expect(buy).toBeVisible();
      console.log(`Funded lifecycle: submitting row deposit ${number}`);
      await page.screenshot({ path: path.join(dir, `buy-${number}-review.png`), fullPage: true });
      await buy.click();
      await expect.poll(() => submissions.length).toBe(start + 2);
      const [approvalTx, tx] = submissions.slice(start);
      assert(approvalTx && tx);
      const approval = erc.decodeFunctionData("approve", approvalTx.data);
      assert.equal(getAddress(approval[0]), vaultAddress);
      assert.equal(approval[1], 100000000n);
      const call = va.decodeFunctionData("depositQuote", tx.data);
      assert.equal(call.maxQuote, 100000000n);
      assert.equal(getAddress(tx.to), vaultAddress);
      const receipt = await rpc.waitForTransaction(tx.hash);
      assert(receipt && receipt.status === 1);
      const fill = receipt.logs.filter(log => getAddress(log.address) === vaultAddress)
        .map(log => va.parseLog(log)).find(log => log?.name === "Deposited");
      assert(fill);
      await expect(row.getByRole("status")).toContainText("Issued");
      await expect(buy).toBeEnabled();
      const after = await balances();
      assert.equal(await cash.allowance(account, vaultAddress), 0n);
      assert.equal(fill.args.holder, account);
      assert.equal(fill.args.shares, call.shares);
      assert.equal(after.shares - before.shares, call.shares);
      assert.equal(after.supply - before.supply, call.shares);
      assert.equal(before.cash - after.cash, fill.args.spentQuote);
      assert(fill.args.spentQuote > 90000000n && fill.args.spentQuote <= 100000000n);
      assets.forEach((_, i) => {
        assert.equal(after.backing[i] - before.backing[i], fill.args.amounts[i]);
        assert.equal(fill.args.amounts[i], (before.backing[i] * call.shares + before.supply - 1n) / before.supply);
      });
      buys.push({ number, before, after, signedShares: call.shares, cap: call.maxQuote, spent: fill.args.spentQuote, refund: call.maxQuote - fill.args.spentQuote, hash: tx.hash, gasUsed: receipt.gasUsed });
      for (const [i, submitted] of submissions.slice(start).entries()) {
        await writeFile(path.join(dir, `buy-${number}-${i}-receipt.json`), JSON.stringify(await rpc.send("eth_getTransactionReceipt", [submitted.hash]), null, 2));
      }
      await page.screenshot({ path: path.join(dir, `buy-${number}.png`), fullPage: true });
      const dismiss = page.getByRole("button", { name: "Dismiss transaction alert", exact: true });
      while (await dismiss.count()) await dismiss.first().click();
    }
    evidence.buys = buys;
    await page.reload();
    await page.locator("[data-live-block]").waitFor();
    await registeredMarket(page, vaultAddress, symbol);
    await row.getByRole("button", { name: `Open ${symbol}`, exact: true }).click();
    console.log("Funded lifecycle: reviewing full redemption");
    await page.getByRole("button", { name: "Redeem", exact: true }).click();
    const before = await balances();
    await page.getByRole("button", { name: "Review quote", exact: true }).click();
    const confirm = page.getByRole("button", { name: "Confirm redemption", exact: true });
    await expect(confirm).toBeVisible();
    const start = submissions.length;
    await confirm.click();
    await expect.poll(() => submissions.length).toBe(start + 1);
    const tx = submissions.at(-1);
    assert(tx);
    const call = va.decodeFunctionData("redeemQuote", tx.data);
    assert.equal(call.shares, before.shares);
    const receipt = await rpc.waitForTransaction(tx.hash);
    assert(receipt && receipt.status === 1);
    const fill = receipt.logs.filter(log => getAddress(log.address) === vaultAddress)
      .map(log => va.parseLog(log)).find(log => log?.name === "Redeemed");
    assert(fill);
    await expect(page.getByRole("status").filter({ hasText: "Confirmed" })).toBeVisible();
    const after = await balances();
    assert.equal(after.shares, 0n);
    assert.equal(before.supply - after.supply, call.shares);
    assert.equal(after.cash - before.cash, fill.args.receivedQuote);
    assert(fill.args.receivedQuote >= call.minQuote);
    assets.forEach((_, i) => assert.equal(before.backing[i] - after.backing[i], before.backing[i] * call.shares / before.supply));
    evidence.redemption = { before, after, minimum: call.minQuote, received: fill.args.receivedQuote, hash: tx.hash, gasUsed: receipt.gasUsed };
    await writeFile(path.join(dir, "redemption-receipt.json"), JSON.stringify(await rpc.send("eth_getTransactionReceipt", [tx.hash]), null, 2));
    await page.screenshot({ path: path.join(dir, "redemption.png"), fullPage: true });
    assert.deepEqual(pageErrors, []);
    evidence.status = "passed";
  } catch (error) {
    evidence.error = error instanceof Error ? error.stack : String(error);
    if (page) {
      evidence.body = await page.locator("body").innerText();
      await page.screenshot({ path: path.join(dir, "failure.png"), fullPage: true });
    }
    throw error;
  } finally {
    await browser.close();
    if (snapshot) { evidence.restored = await rpc.send("evm_revert", [snapshot]); assert.equal(evidence.restored, true); }
    evidence.pageErrors = pageErrors;
    evidence.buys = buys;
    await writeFile(path.join(dir, "result.json"), JSON.stringify(evidence, (_, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
    rpc.destroy();
  }
}

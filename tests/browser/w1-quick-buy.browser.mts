import { observeAssetRows } from "../helpers/asset-observation.mts";
import { emptyCatalogSnapshot } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { stringValue } from "../helpers/assert-values.cts";
import { transactionEnvelope } from "../helpers/wallet-request.cts";
import { present } from "../../scripts/lib/values.cts";
import type { WalletRequest } from "../helpers/browser-globals.js";
import {
  issuance,
  issuanceVault,
  issuanceState,
  assertIssuance,
} from "../fork/cases/native-issuance.mts";
import { emptyCatalogPage } from "../fork/cases/catalog-fixture.cts";
import { readFixtureConfig } from "../fork/cases/config.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { Block, Contract, JsonRpcProvider, getAddress } from "ethers";

// Run against a dedicated, funded QA Anvil and matching frontend. The snapshot is
// restored after evidence capture. TEST_MARKET_TOKEN must name a registered market.
const origin = new URL(present(process.env.FRONTEND_URL));
const walletUrl = new URL(present(process.env.RPC_URL));
for (const url of [origin, walletUrl]) {
  assert.equal(
    url.href,
    `http://127.0.0.1:${url.port}/`,
    "Use an explicit loopback QA port",
  );
}
const target = getAddress(present(process.env.TEST_MARKET_TOKEN));
const evidence = path.resolve(
  process.env.QA_EVIDENCE_DIR ?? `test-results/W1-${Date.now()}`,
);
await mkdir(evidence, { recursive: true });
const base = JSON.parse(
  await readFile(
    new URL("../../contracts/config/base-fork.json", import.meta.url),
    "utf8",
  ),
);
const abi = [
  "function symbol() view returns(string)",
  "function decimals() view returns(uint8)",
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
];
const read = new JsonRpcProvider(walletUrl.href, undefined, {
  cacheTimeout: -1,
});
const wallet = new JsonRpcProvider(walletUrl.href, undefined, {
  cacheTimeout: -1,
});
const app = new JsonRpcProvider(new URL("api/rpc", origin).href, undefined, {
  cacheTimeout: -1,
});
const spend = 10_000_000n;
const result: {
  scenario: string;
  status: string;
  revision: string;
  action: string;
  expected: string;
  catalog: string;
  token: string;
  requests: Array<{
    method: string;
    elapsedMs: number;
    accounts?: string[];
    hash?: unknown;
    from?: unknown;
    to?: unknown;
    data?: unknown;
    value?: unknown;
  }>;
  receipts: Array<{
    hash: string;
    nonce: number;
    status: number;
    block: number;
    blockHash: string;
  }>;
  blocks?: {
    upstream: { number: number; hash: string | null };
    deployment: { number: number; hash: string | null };
    fixture: { number: number; hash: string | null };
  };
  account?: string;
  chainId?: number;
  decimals?: { usdc: number; token: number };
  before?: { block: number; usdc: string; token: string; allowance: string };
  signedShares?: unknown;
  initialUI?: import("../helpers/browser-globals.js").ScrollObservation;
  approved?: { block: number; usdc: string; token: string; allowance: string };
  after?: { block: number; usdc: string; token: string; allowance: string };
  spent?: unknown;
  refund?: string;
  ui?: import("../helpers/browser-globals.js").ScrollObservation;
  feedback?: string;
  error?: string;
  messages?: string[] | never[];
  venue?: string;
  factory?: string;
} = {
  scenario: "W1",
  status: "failed",
  revision: execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: new URL("../../frontend", import.meta.url),
    encoding: "utf8",
  }).trim(),
  action:
    "A disconnected wallet clicks the registered market's 10 USDC Quick Buy once with zero allowance.",
  expected:
    "One connection, approval and issuance, with the same table and scroll position and no full-page loader.",
  catalog:
    "External discovery feed is empty. Market, quote, trade and balances come from the fork.",
  token: target,
  requests: [],
  receipts: [],
};
let snapshot, browser, context, page;
try {
  const { configured, manifest, localWalletRpc } =
    await readFixtureConfig(origin);
  Object.assign(result, {
    venue: manifest.venue,
    factory: manifest.contracts.factory,
  });
  assert(
    configured && manifest.quickBuyRouter && manifest.usdtRouter,
    "Missing QA deployment or routers",
  );
  assert.equal(new URL(localWalletRpc).href, walletUrl.href);
  const nodeInfo = await read.send("anvil_nodeInfo", []);
  assert.equal(nodeInfo.forkConfig?.forkBlockNumber, base.blockNumber);
  assert.equal(manifest.chainId, base.chainId);
  assert.equal((await read.getNetwork()).chainId, BigInt(base.chainId));
  assert.equal((await app.getNetwork()).chainId, BigInt(base.chainId));
  const upstream = await read.getBlock(base.blockNumber);
  assert.equal(upstream!.hash, base.blockHash);
  const deployment = await read.getBlock(manifest.deploymentBlock);
  assert.equal(
    (await app.getBlock(manifest.deploymentBlock))!.hash,
    deployment!.hash,
  );
  const fixture = await read.getBlock("latest");
  assert.equal((await app.getBlock(fixture!.number))!.hash, fixture!.hash);
  const identity = (block: Block | null) => ({
    number: block!.number,
    hash: block!.hash,
  });
  result.blocks = {
    upstream: identity(upstream),
    deployment: identity(deployment),
    fixture: identity(fixture),
  };
  const account = (
    await wallet.getSigner(Number(process.env.TEST_ACCOUNT_INDEX ?? 2))
  ).address;
  const vault = await issuanceVault(manifest, read, target);
  const router = vault.target,
    usdc = new Contract(manifest.settlementToken, abi, read);
  const token = new Contract(target, abi, read);
  const symbol = await token.symbol();
  result.account = account;
  result.chainId = manifest.chainId;
  result.decimals = {
    usdc: Number(await usdc.decimals()),
    token: Number(await token.decimals()),
  };
  async function balances(blockTag: number) {
    const [settlement, shares, allowance] = await Promise.all([
      usdc.balanceOf(account, { blockTag }),
      token.balanceOf(account, { blockTag }),
      usdc.allowance(account, router, { blockTag }),
    ]);
    return {
      block: blockTag,
      usdc: settlement.toString(),
      token: shares.toString(),
      allowance: allowance.toString(),
    };
  }
  result.before = await balances(fixture!.number);
  const initialIssuance = await issuanceState(vault, fixture!.number);
  assert.equal(
    result.before.allowance,
    "0",
    "Start W1 from a zero-allowance fixture",
  );
  assert(
    BigInt(result.before.usdc) >= spend,
    "Fund the W1 account with at least 10 USDC",
  );
  snapshot = await wallet.send("evm_snapshot", []);

  browser = await chromium.launch();
  context = await browser.newContext({
    viewport: { width: 1440, height: 780 },
    reducedMotion: "reduce",
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  page = await browserPage(context.newPage());
  page.setDefaultTimeout(60000);
  await page.route("**/api/assets?**", emptyCatalogPage);
  await page.route("**/api/v1/assets?*", emptyCatalogSnapshot);
  let connected = false;
  await page.exposeFunction(
    "requestLocalWallet",
    async ({ method, params = [] }: WalletRequest) => {
      const request: {
        method: string;
        elapsedMs: number;
        accounts?: string[];
        hash?: unknown;
        from?: string;
        to?: string;
        data?: string;
        value?: string;
      } = { method, elapsedMs: Date.now() - start };
      result.requests.push(request);
      if (method === "eth_accounts")
        return (request.accounts = connected ? [account] : []);
      if (method === "eth_requestAccounts") {
        assert(!connected, "Additional connection prompt");
        connected = true;
        return (request.accounts = [account]);
      }
      if (method === "eth_sendTransaction") {
        const { from, to, data, value } = transactionEnvelope(params[0]);
        Object.assign(request, { from, to, data, value });
        assert(connected);
        assert.equal(getAddress(from), account);
        assert.equal(BigInt(value ?? 0), 0n);
        const signature = result.requests.filter(
          (r) => r.method === method,
        ).length;
        if (signature === 1) {
          assert.equal(getAddress(to), usdc.target);
          const [spender, amount] = usdc.interface.decodeFunctionData(
            "approve",
            data,
          );
          assert.equal(spender, router);
          assert.equal(amount, spend);
        } else {
          assert.equal(signature, 2, "Additional signing request");
          assert.equal(getAddress(to), router);
          const [shares, maximum] = issuance.decodeFunctionData(
            "depositQuote",
            data,
          );
          assert(shares > 0n);
          assert.equal(maximum, spend);
          result.signedShares = shares.toString();
        }
        request.hash = await wallet.send(method, params);
        return request.hash;
      }
      assert(
        /^eth_(?:chainId|blockNumber|get\w+|estimateGas|call|feeHistory|gasPrice|maxPriorityFeePerGas)$/.test(
          method,
        ),
        method,
      );
      return wallet.send(method, params);
    },
  );
  await page.addInitScript(() => {
    window.ethereum = { request: (args) => window.requestLocalWallet(args) };
  });
  const start = Date.now();
  const observedAssets = observeAssetRows(page);
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  const markets = page.locator("#markets");
  const buy = markets.getByRole("button", {
    name: `Buy ${symbol} · 10`,
    exact: true,
  });
  const row = buy.locator("xpath=ancestor::li");
  await expect(buy).toBeVisible({ timeout: 60000 });
  assert(
    result.requests.some(
      (r) => r.method === "eth_accounts" && !r.accounts!.length,
    ),
  );
  assert(!connected);
  await buy.evaluate(async (button) => {
    button.scrollIntoView({ block: "center", behavior: "instant" });
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
    const row = button.closest<HTMLElement>("li"),
      table = row!.closest<HTMLElement>("ul"),
      markets = table!.closest<HTMLElement>("#markets");
    const selector = "[data-fusion-loader]";
    const observation = {
      startY: scrollY,
      minY: scrollY,
      maxY: scrollY,
      clicks: 0,
      loaderAppearances: document.querySelectorAll(selector).length,
      detached: false,
    };
    const record = () => {
      observation.minY = Math.min(observation.minY, scrollY);
      observation.maxY = Math.max(observation.maxY, scrollY);
      observation.detached ||= ![button, row, table, markets].every(
        (el) => el!.isConnected,
      );
    };
    const observe = (changes: MutationRecord[]) => {
      record();
      for (const change of changes) {
        for (const n of change.removedNodes) {
          if ([button, row, table, markets].some((el) => n.contains(el)))
            observation.detached = true;
        }
        for (const n of change.addedNodes) {
          if (
            n instanceof Element &&
            (n.matches(selector) || n.querySelector(selector))
          )
            observation.loaderAppearances++;
        }
      }
    };
    const observer = new MutationObserver(observe);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
    addEventListener("scroll", record);
    button.addEventListener("click", () => observation.clicks++, true);
    window.w1Observation = () => {
      observe(observer.takeRecords());
      return {
        ...observation,
        endY: scrollY,
        displayedBlock: row!.dataset.marketBlock,
      };
    };
  });
  result.initialUI = await page.evaluate(() => window.w1Observation());
  assert(result.initialUI.startY > 0, "Exercise a nonzero scroll position");
  assert.equal(result.initialUI.loaderAppearances, 0);
  await page.screenshot({ path: path.join(evidence, "before.png") });
  await buy.click();
  await expect(row.getByRole("status")).toContainText(
    /Issued .*Confirmed in block/,
    { timeout: 60000 },
  );
  assert.equal(page.url(), origin.href);
  assert.equal(context.pages().length, 1);
  const prompts = result.requests.filter((r) =>
    ["eth_requestAccounts", "eth_sendTransaction"].includes(r.method),
  );
  assert.deepEqual(
    prompts.map((r) => r.method),
    ["eth_requestAccounts", "eth_sendTransaction", "eth_sendTransaction"],
  );
  for (const request of prompts.slice(1)) {
    const tx = await read.getTransaction(stringValue(request.hash)),
      receipt = await read.getTransactionReceipt(stringValue(request.hash));
    assert.equal(receipt!.status, 1);
    assert.equal(receipt!.from, account);
    assert.equal(receipt!.to, getAddress(stringValue(request.to)));
    Object.assign(request, { nonce: tx!.nonce, chainId: Number(tx!.chainId) });
    result.receipts.push({
      hash: tx!.hash,
      nonce: tx!.nonce,
      status: receipt!.status,
      block: receipt!.blockNumber,
      blockHash: receipt!.blockHash,
    });
  }
  const [approval, swap] = result.receipts;
  result.approved = await balances(approval.block);
  result.after = await balances(swap.block);
  assert.equal(BigInt(result.approved.allowance), spend);
  const receipt = await read.getTransactionReceipt(swap.hash);
  const fills = receipt!.logs.filter(
    (l) =>
      l.address.toLowerCase() === stringValue(router).toLowerCase() &&
      l.topics[0] === issuance.getEvent("DepositedQuote")!.topicHash,
  );
  assert.equal(fills.length, 1);
  const fill = issuance.parseLog(fills[0])!.args;
  assert.equal(fill.holder, account);
  assert.equal(fill.shares, BigInt(stringValue(result.signedShares)));
  assert.equal(
    BigInt(result.after.token) - BigInt(result.before.token),
    fill.shares,
  );
  assert.equal(
    BigInt(result.before.usdc) - BigInt(result.after.usdc),
    fill.spent,
  );
  assert(fill.spent <= spend);
  assert.equal(BigInt(result.after.allowance), 0n);
  assertIssuance(
    initialIssuance,
    await issuanceState(vault, swap.block),
    fill.shares,
  );
  result.spent = fill.spent.toString();
  result.refund = (spend - fill.spent).toString();
  assert(BigInt(result.after.token) > BigInt(result.before.token));
  await expect(row.getByRole("status")).toContainText(
    `Confirmed in block ${swap.block}`,
  );
  await observedAssets.market(row, token.target.toString(), swap.block, read);
  result.ui = await page.evaluate(() => window.w1Observation());
  result.feedback = await row.getByRole("status").innerText();
  assert.equal(result.ui.clicks, 1);
  assert.equal(result.ui.loaderAppearances, 0, "Full-page loader returned");
  assert.equal(
    result.ui.detached,
    false,
    "Selected table, row or button was removed",
  );
  assert.equal(
    result.ui.minY,
    result.ui.startY,
    "Page scrolled up during Quick Buy",
  );
  assert.equal(
    result.ui.maxY,
    result.ui.startY,
    "Page scrolled down during Quick Buy",
  );
  result.status = "passed";
} catch (error) {
  result.error = error instanceof Error ? error.message : String(error);
  if (page) {
    result.ui = await page
      .evaluate(() => window.w1Observation?.())
      .catch(() => undefined);
    result.messages = await page
      .locator('[role="status"],[role="alert"]')
      .allTextContents()
      .catch(() => []);
  }
  throw error;
} finally {
  try {
    if (page)
      await page.screenshot({
        path: path.join(evidence, "after.png"),
        timeout: 10000,
      });
    if (context)
      await context.tracing.stop({ path: path.join(evidence, "trace.zip") });
  } finally {
    try {
      if (browser) await browser.close();
      if (snapshot)
        assert(
          await wallet.send("evm_revert", [snapshot]),
          "Could not restore the W1 fixture snapshot",
        );
    } finally {
      read.destroy();
      wallet.destroy();
      app.destroy();
      await writeFile(
        path.join(evidence, "result.json"),
        JSON.stringify(result, null, 2) + "\n",
      );
      console.log(`W1 ${result.status} · ${evidence}`);
    }
  }
}

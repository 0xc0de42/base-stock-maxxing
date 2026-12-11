import { emptyCatalogSnapshot } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { transactionEnvelope } from "../helpers/wallet-request.cts";
import { present } from "../../scripts/lib/values.cts";
import { recordValue, stringValue } from "../helpers/assert-values.cts";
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
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  Addressable,
  Contract,
  JsonRpcProvider,
  TransactionReceipt,
  formatUnits,
  getAddress,
  parseUnits,
} from "ethers";
import { erc20, marketReference } from "../fork/cases/market-reference.mts";

// M1. Point both variables at the same disposable Anvil fork and its frontend.
// TEST_MARKET_TOKEN must be a registered token paired with the settlement token.
const origin = new URL(present(process.env.FRONTEND_URL));
const endpoint = new URL(present(process.env.LOCAL_BASE_RPC_URL));
for (const url of [origin, endpoint]) assert.equal(url.hostname, "127.0.0.1");
const token = getAddress(present(process.env.TEST_MARKET_TOKEN));
const output = process.env.EVIDENCE_DIR;
if (output) await mkdir(output, { recursive: true });
const rpc = new JsonRpcProvider(endpoint.href, undefined, { cacheTimeout: -1 });
const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, {
  cacheTimeout: -1,
});
const result: {
  scenario: string;
  status: string;
  url: string;
  requests: Array<{
    method: "eth_sendTransaction";
    from: string;
    chainId: number;
    to: `0x${string}`;
    nonce: number;
    hash: unknown;
    status: number;
    block: number;
    blockHash: string;
    timestamp: number;
    submittedAt: number;
    observedAt: number;
  }>;
  revision: string;
  action: string;
  expected: string;
  elapsedMs?: number;
  row?: { block: number; values: { [k: string]: unknown } };
  rowBlockHash?: string | null;
  reference?: {
    token: `0x${string}`;
    vault: unknown;
    manager: string;
    poolId: `0x${string}`;
    currency0: unknown;
    currency1: unknown;
    sqrtPriceX96: bigint;
    liquidity: bigint;
    decimals: unknown;
    quoteDecimals: unknown;
    balance: unknown;
    supply: unknown;
    turnover: bigint;
    firstBlock: unknown;
    cutoffTimestamp: number;
    swaps: {
      hash: unknown;
      block: unknown;
      index: unknown;
      signedTokenRaw: unknown;
    }[];
    spot: number;
    supplyValue: number;
    volume: number;
    expected: { Price: string; "Supply value": string; Volume: string };
  };
  holdings?: { text: unknown; block: number };
  sameDocument?: boolean;
  error?: string;
  venue?: string;
  factory?: string;
  fixtureBlock?: number;
  fixtureHash?: string | null;
  fixtureTimestamp?: number;
  account?: string;
  symbol?: string;
  token?: string;
  before?: { shares: bigint; settlement: bigint; rowBlock?: number };
} = {
  scenario: "M1",
  status: "failed",
  url: origin.href,
  requests: [],
  revision:
    process.env.APP_REVISION ??
    execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      cwd: new URL("../../frontend", import.meta.url),
    }).trim(),
  action:
    "Buy a visible registered portfolio for 10 USDC and open My holdings after confirmation.",
  expected:
    "The row reaches the receipt block within 60 seconds. Spot, supply value, volume and holdings reconcile at that block.",
};
let browser, page;
try {
  const { configured, manifest, localWalletRpc } =
    await readFixtureConfig(origin);
  Object.assign(result, {
    venue: manifest.venue,
    factory: manifest.contracts.factory,
  });
  assert(configured && manifest.quickBuyRouter);
  assert.equal(new URL(localWalletRpc).href, endpoint.href);
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  await rpc.send("anvil_nodeInfo", []);
  const fixture = await rpc.getBlock("latest");
  const checkpoint = await app.getBlock(fixture!.number);
  assert.equal(
    checkpoint?.hash,
    fixture!.hash,
    "App RPC and direct Anvil RPC must share the fixture",
  );
  const issueVault = await issuanceVault(manifest, rpc, token);
  const initialIssuance = await issuanceState(issueVault, fixture!.number);
  const account = (
    await rpc.getSigner(Number(process.env.TEST_ACCOUNT_INDEX ?? 2))
  ).address;
  const shares = new Contract(token, erc20, rpc),
    quote = new Contract(manifest.settlementToken, erc20, rpc);
  const [symbol, before, cash, quoteDecimals] = await Promise.all([
    shares.symbol(),
    shares.balanceOf(account),
    quote.balanceOf(account),
    quote.decimals(),
  ]);
  assert(
    cash >= parseUnits("10", quoteDecimals),
    "Fund the buyer with 10 settlement tokens",
  );
  Object.assign(result, {
    fixtureBlock: fixture!.number,
    fixtureHash: fixture!.hash,
    fixtureTimestamp: fixture!.timestamp,
    account,
    symbol,
    token,
    before: { shares: before, settlement: cash },
  });
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "en-US",
  });
  page = await browserPage(context.newPage());
  page.setDefaultTimeout(60000);
  // Cut the external catalog out of the fixture. Registry, row data and all transactions stay live.
  await page.route("**/api/assets?**", emptyCatalogPage);
  await page.route("**/api/v1/assets?*", emptyCatalogSnapshot);
  let connected = false,
    swapReceipt: TransactionReceipt | undefined,
    receiptSeen;
  await page.exposeFunction(
    "m1Wallet",
    async ({ method, params = [] }: WalletRequest) => {
      if (method === "eth_accounts") return connected ? [account] : [];
      if (method === "eth_requestAccounts") {
        connected = true;
        return [account];
      }
      if (method === "eth_sendTransaction") {
        const tx = transactionEnvelope(params[0]),
          to = getAddress(stringValue(recordValue(tx).to));
        assert.equal(getAddress(stringValue(recordValue(tx).from)), account);
        assert(
          [manifest.settlementToken, issueVault.target]
            .map((value) => getAddress(stringValue(value)))
            .includes(to),
        );
        const submittedAt = Date.now();
        const hash = await rpc.send(method, params);
        const receipt = await rpc.getTransactionReceipt(hash);
        const observedAt = Date.now();
        assert.equal(
          receipt?.status,
          1,
          `Expected an automined success for ${hash}`,
        );
        const block = await rpc.getBlock(receipt.blockNumber);
        result.requests.push({
          method,
          from: account,
          chainId: 31337,
          to,
          nonce: (await rpc.getTransaction(hash))!.nonce,
          hash,
          status: receipt.status,
          block: receipt.blockNumber,
          blockHash: receipt.blockHash,
          timestamp: block!.timestamp,
          submittedAt,
          observedAt,
        });
        assert(
          block!.timestamp >= fixture!.timestamp,
          "Imported fork clock precedes fixture head. Restore the fixture and advance Anvil's clock before running M1.",
        );
        if (to === getAddress(stringValue(issueVault.target))) {
          swapReceipt = receipt;
          receiptSeen = observedAt;
        }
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
  await page.addInitScript(() => {
    window.ethereum = { request: (args) => window.m1Wallet(args) };
  });
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  const table = page.locator("#markets");
  const buy = table.getByRole("button", {
    name: `Buy ${symbol} · 10`,
    exact: true,
  });
  const row = buy.locator("xpath=ancestor::li");
  await expect(row).toHaveAttribute("data-market-block", /\d+/, {
    timeout: 60000,
  });
  await buy.scrollIntoViewIfNeeded();
  await expect(buy).toBeInViewport();
  result.before!.rowBlock = Number(await row.getAttribute("data-market-block"));
  const originalDocument = await page.evaluateHandle(() => document);
  const header = table
    .getByRole("button", { name: "Price", exact: true })
    .locator("..");
  const labels = await header.locator(":scope > *").allTextContents();
  await buy.click();
  await expect.poll(() => swapReceipt?.status, { timeout: 60000 }).toBe(1);
  const deadline = receiptSeen! + 60000;
  await expect
    .poll(async () => Number(await row.getAttribute("data-market-block")), {
      timeout: Math.max(1, deadline - Date.now()),
    })
    .toBeGreaterThanOrEqual(present(swapReceipt).blockNumber);
  assert(swapReceipt);
  const capture = await row.evaluate((li, headings) => {
    const cells = [...li.children].filter(
      (el) => el.tagName === "SPAN" && el.getClientRects().length,
    );
    if (cells.length !== headings.length)
      throw new Error("Row cells differ from visible column headers");
    return {
      block: Number(li.dataset.marketBlock),
      values: Object.fromEntries(
        headings.map((name, i) => [
          name,
          (cells[i] as HTMLElement).innerText.trim(),
        ]),
      ),
    };
  }, labels);
  result.elapsedMs = Date.now() - receiptSeen!;
  assert(
    result.elapsedMs <= 60000,
    "Row reached the receipt block after 60 seconds",
  );
  assert(capture.block >= swapReceipt.blockNumber);
  result.row = capture;
  if (output)
    await row.screenshot({ path: path.join(output, "market-row.png") });
  const head = await rpc.getBlock(capture.block);
  result.rowBlockHash = head!.hash;
  const chain = await marketReference(
    rpc,
    manifest,
    head,
    shares,
    quote,
    account,
  );
  result.reference = chain;
  assert(
    !chain.swaps.some((s) => s.hash === swapReceipt!.hash),
    "Vault issuance must not invent share-pool turnover",
  );
  const fills = swapReceipt.logs.filter(
    (l) =>
      l.address === issueVault.target &&
      l.topics[0] === issuance.getEvent("DepositedQuote")!.topicHash,
  );
  assert.equal(fills.length, 1);
  const fill = issuance.parseLog(fills[0])!.args;
  assert.equal(fill.holder, account);
  assert.equal(chain.balance! - before, fill.shares);
  assert.equal(
    cash -
      (await quote.balanceOf(account, { blockTag: swapReceipt.blockNumber })),
    fill.spent,
  );
  assert(fill.spent <= parseUnits("10", quoteDecimals));
  assertIssuance(
    initialIssuance,
    await issuanceState(issueVault, swapReceipt.blockNumber),
    fill.shares,
  );
  assert(chain.balance! > before);
  for (const [label, expected] of Object.entries(chain.expected))
    assert.equal(capture.values[label], expected, label);

  await table.getByRole("button", { name: /My holdings/i }).click();
  const holdings = table.getByRole("button", {
    name: `${formatUnits(present(chain.balance), chain.decimals).replace(/\.0$/, "")} ${symbol}`,
    exact: true,
  });
  await expect(holdings).toBeVisible();
  result.holdings = await holdings.evaluate((button) => ({
    text: (button as HTMLElement).innerText,
    block: Number(
      button
        .closest<HTMLElement>("[data-live-block]")!
        .getAttribute("data-live-block"),
    ),
  }));
  assert.equal(
    result.holdings.block,
    capture.block,
    "Holdings and row must describe the same block on this dedicated fork",
  );
  assert.equal((await rpc.getBlock(capture.block))!.hash, head!.hash);
  result.sameDocument = await originalDocument.evaluate(
    (original) => original === document,
  );
  assert(
    result.sameDocument,
    "Reconciliation must happen without reloading the document",
  );
  if (output)
    await table.screenshot({ path: path.join(output, "holdings.png") });
  result.status = "passed";
} catch (error) {
  result.error = error instanceof Error ? error.message : String(error);
  if (output && page)
    await page
      .screenshot({ path: path.join(output, "failure.png"), timeout: 3000 })
      .catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  rpc.destroy();
  app.destroy();
  const json = JSON.stringify(
    result,
    (_, v) => (typeof v === "bigint" ? v.toString() : v),
    2,
  );
  if (output) await writeFile(path.join(output, "M1.json"), json + "\n");
  console.log(json);
}

import { activityKey } from "../../frontend/src/fusion/live/activity.ts";
import { journalScope } from "../../frontend/src/fusion/live/journal.ts";
import { asAddress } from "../../frontend/src/fusion/live/units.ts";
import { emptyCatalogSnapshot } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { transactionEnvelope } from "../helpers/wallet-request.cts";
import type { TransactionEnvelope } from "../helpers/browser-globals.js";
type WalletObservation = Omit<Partial<TransactionEnvelope>, "chainId"> & {
  method: string;
  chainId: bigint | string;
  account: string;
  hash?: string;
};
import { present } from "../../scripts/lib/values.cts";
import { recordValue, arrayValue } from "../helpers/assert-values.cts";
import type { WalletRequest } from "../helpers/browser-globals.js";
import { issuance, issuanceVault } from "../fork/cases/native-issuance.mts";
import { emptyCatalogPage } from "../fork/cases/catalog-fixture.cts";
import { readFixtureConfig } from "../fork/cases/config.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  AddressLike,
  Block,
  BlockTag,
  Contract,
  FetchRequest,
  getAddress,
  JsonRpcProvider,
  Typed,
} from "ethers";

// The alternate RPC is a separate loopback Anvil with a different chain ID.
// Both variants start at the same fixture and restore it when finished.
const origin = new URL(present(process.env.FRONTEND_URL));
const local = new URL(present(process.env.LOCAL_BASE_RPC_URL));
const alternate = new URL(present(process.env.ALTERNATE_WALLET_RPC_URL));
for (const url of [origin, local, alternate])
  assert.equal(url.href, `http://127.0.0.1:${url.port}/`);
assert.notEqual(local.href, alternate.href);
const dir = path.resolve(
  process.env.QA_EVIDENCE_DIR ?? `test-results/W3-${Date.now()}`,
);
await mkdir(dir, { recursive: true });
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
  "event Approval(address indexed owner,address indexed spender,uint256 amount)",
];
const target = getAddress(present(process.env.TEST_MARKET_TOKEN));
const openRpc = (url: string | FetchRequest | undefined) =>
  new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
const read = openRpc(local.href),
  wallet = openRpc(local.href),
  other = openRpc(alternate.href);
const app = openRpc(new URL("api/rpc", origin).href);
const blockId = (block: Block | null) => ({
  number: block!.number,
  hash: block!.hash,
});
const spend = 10_000_000n;
const report: {
  id: string;
  status: string;
  revision: string;
  origin: string;
  localRpc: string;
  alternateRpc: string;
  token: string;
  expected: string;
  variants: Array<{
    variant: string;
    status: string;
    requests: WalletObservation[];
    before?: {
      original: {
        usdcRaw: bigint;
        tokenRaw: bigint;
        allowanceRaw: bigint;
        nonce: number;
      };
      second: {
        usdcRaw: bigint;
        tokenRaw: bigint;
        allowanceRaw: bigint;
        nonce: number;
      };
    };
    alternateStart?: { number: number; hash: string | null };
    approval?: {
      hash: string;
      from: string;
      to: string;
      nonce: number;
      chainId: bigint;
      status: number;
      block: number;
      blockHash: string;
      amountRaw: unknown;
    };
    switch?: {
      event: string;
      value: string | unknown[];
      listeners: number;
      afterMinedBlock: number;
    };
    ui?: { message: string; notice: string; rowBlock: string | null };
    activity?: unknown;
    after?: {
      original: {
        usdcRaw: bigint;
        tokenRaw: bigint;
        allowanceRaw: bigint;
        nonce: number;
      };
      second: {
        usdcRaw: bigint;
        tokenRaw: bigint;
        allowanceRaw: bigint;
        nonce: number;
      };
    };
    fills?: string[];
    alternateEnd?: { number: number; hash: string | null };
    swapRequests?: number;
    error?: unknown;
    messages?: string[] | never[];
  }>;
  error?: unknown;
  venue?: string;
  factory?: string;
  upstream?: { number: number; hash: string | null };
  deployment?: { number: number; hash: string | null };
  fixture?: { number: number; hash: string | null };
  account?: unknown;
  alternateAccount?: unknown;
  chainId?: bigint;
  alternateChainId?: bigint;
  spender?: string | import("ethers").Addressable;
  settlement?: string | import("ethers").Addressable;
  decimals?: { settlement: number; token: number };
} = {
  id: "W3",
  status: "failed",
  revision:
    process.env.APP_REVISION ||
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  origin: origin.origin,
  localRpc: local.origin,
  alternateRpc: alternate.origin,
  token: target,
  expected:
    "After the approval is mined, a wallet change stops the buy. Only the original approval is signed and confirmed.",
  variants: [],
};
let browser;
try {
  const { configured, manifest, localWalletRpc } =
    await readFixtureConfig(origin);
  Object.assign(report, {
    venue: manifest.venue,
    factory: manifest.contracts.factory,
  });
  assert(configured && manifest.quickBuyRouter && manifest.usdtRouter);
  assert.equal(new URL(localWalletRpc).href, local.href);
  const [localNet, otherNet, localNode] = await Promise.all([
    read.getNetwork(),
    other.getNetwork(),
    read.send("anvil_nodeInfo", []),
  ]);
  await other.send("anvil_nodeInfo", []);
  assert.equal(localNet.chainId, BigInt(base.chainId));
  assert.equal((await app.getNetwork()).chainId, localNet.chainId);
  assert.equal(manifest.chainId, base.chainId);
  assert.equal(localNode.forkConfig.forkBlockNumber, base.blockNumber);
  assert.notEqual(otherNet.chainId, localNet.chainId);
  const [upstream, deploy, fixture] = await Promise.all(
    [base.blockNumber, manifest.deploymentBlock, "latest"].map((tag) =>
      read.getBlock(tag),
    ),
  );
  assert.equal(upstream!.hash, base.blockHash);
  for (const block of [deploy, fixture])
    assert.equal((await app.getBlock(block!.number))!.hash, block!.hash);
  const [original, second] = (await read.send("eth_accounts", []))
    .slice(2, 4)
    .map(getAddress);
  const spender = (await issuanceVault(manifest, read, target)).target;
  const usdc = new Contract(manifest.settlementToken, abi, read),
    token = new Contract(target, abi, read);
  const symbol = await token.symbol();
  Object.assign(report, {
    upstream: blockId(upstream),
    deployment: blockId(deploy),
    fixture: blockId(fixture),
    account: original,
    alternateAccount: second,
    chainId: localNet.chainId,
    alternateChainId: otherNet.chainId,
    spender,
    settlement: usdc.target,
    decimals: {
      settlement: Number(await usdc.decimals()),
      token: Number(await token.decimals()),
    },
  });
  async function balances(
    account: AddressLike,
    blockTag: BlockTag | undefined,
  ) {
    const [usdcRaw, tokenRaw, allowanceRaw, nonce] = await Promise.all([
      usdc.balanceOf(account, { blockTag }),
      token.balanceOf(account, { blockTag }),
      usdc.allowance(account, spender, { blockTag }),
      read.getTransactionCount(account, blockTag),
    ]);
    return { usdcRaw, tokenRaw, allowanceRaw, nonce };
  }
  browser = await chromium.launch();
  for (const variant of ["account", "network"]) {
    const leg: {
      variant: string;
      status: string;
      requests: WalletObservation[];
      before?: {
        original: {
          usdcRaw: bigint;
          tokenRaw: bigint;
          allowanceRaw: bigint;
          nonce: number;
        };
        second: {
          usdcRaw: bigint;
          tokenRaw: bigint;
          allowanceRaw: bigint;
          nonce: number;
        };
      };
      alternateStart?: { number: number; hash: string | null };
      approval?: {
        hash: string;
        from: string;
        to: string;
        nonce: number;
        chainId: bigint;
        status: number;
        block: number;
        blockHash: string;
        amountRaw: unknown;
      };
      switch?: {
        event: string;
        value: string | unknown[];
        listeners: number;
        afterMinedBlock: number;
      };
      ui?: { message: string; notice: string; rowBlock: string | null };
      activity?: unknown;
      after?: {
        original: {
          usdcRaw: bigint;
          tokenRaw: bigint;
          allowanceRaw: bigint;
          nonce: number;
        };
        second: {
          usdcRaw: bigint;
          tokenRaw: bigint;
          allowanceRaw: bigint;
          nonce: number;
        };
      };
      fills?: string[];
      alternateEnd?: { number: number; hash: string | null };
      swapRequests?: number;
      error?: unknown;
      messages?: string[] | never[];
    } = { variant, status: "failed", requests: [] };
    report.variants.push(leg);
    const snapshot = await read.send("evm_snapshot", []);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await browserPage(context.newPage());
    page.setDefaultTimeout(60_000);
    const receiptGate = Promise.withResolvers<void>();
    let receiptHeld = false,
      activeAccount = original,
      activeChain = localNet.chainId,
      approvalHash = "";
    try {
      await context.tracing.start({ snapshots: true, screenshots: true });
      assert.equal((await read.getBlock("latest"))!.hash, fixture!.hash);
      leg.before = {
        original: await balances(original, fixture!.number),
        second: await balances(second, fixture!.number),
      };
      assert.equal(leg.before.original.allowanceRaw, 0n);
      assert(leg.before.original.usdcRaw >= spend);
      const otherStart = await other.getBlock("latest");
      leg.alternateStart = blockId(otherStart);
      await page.route("**/api/assets?**", emptyCatalogPage);
      await page.route("**/api/v1/assets?*", emptyCatalogSnapshot);
      // Keep the original (successful) receipt on the wire until the real
      // wallet event has reached the app. No mining or receipt is simulated.
      await page.route("**/api/rpc", async (route) => {
        const calls = [route.request().postDataJSON()].flat();
        if (
          approvalHash &&
          calls.some(
            (c) =>
              c.method === "eth_getTransactionReceipt" &&
              c.params[0] === approvalHash,
          )
        ) {
          receiptHeld = true;
          await receiptGate.promise;
        }
        await route.continue().catch((error) => {
          if (!page.isClosed()) throw error;
        });
      });
      await page.exposeFunction(
        "w3Wallet",
        async ({ method, params = [] }: WalletRequest) => {
          const request: WalletObservation = {
            method,
            chainId: activeChain,
            account: activeAccount,
          };
          leg.requests.push(request);
          if (method === "eth_accounts" || method === "eth_requestAccounts")
            return [activeAccount];
          const node = activeChain === localNet.chainId ? wallet : other;
          if (method === "eth_sendTransaction") {
            const tx = Object.assign(request, transactionEnvelope(params[0]));
            assert.equal(
              leg.requests.filter((r) => r.method === method).length,
              1,
              "Unexpected additional signing request",
            );
            assert.equal(getAddress(tx.from), original);
            assert.equal(getAddress(tx.to), usdc.target);
            assert.equal(activeChain, localNet.chainId);
            const [approvedRouter, amount] = usdc.interface.decodeFunctionData(
              "approve",
              tx.data,
            );
            assert.equal(approvedRouter, spender);
            assert.equal(amount, spend);
            request.hash = approvalHash = await node.send(method, params);
            return approvalHash;
          }
          assert(
            /^eth_(?:chainId|blockNumber|get\w+|estimateGas|call|feeHistory|gasPrice|maxPriorityFeePerGas)$/.test(
              method,
            ),
            method,
          );
          return node.send(method, params);
        },
      );
      await page.addInitScript(() => {
        const listeners = new Map();
        window.ethereum = {
          request: (args) => window.w3Wallet(args),
          on(name, fn) {
            if (!listeners.has(name)) listeners.set(name, new Set());
            listeners.get(name).add(fn);
          },
          removeListener(name, fn) {
            listeners.get(name)?.delete(fn);
          },
        };
        window.changeWallet = (name, value) => {
          for (const fn of listeners.get(name) ?? []) fn(value);
          return listeners.get(name)?.size ?? 0;
        };
      });
      await page.goto(origin.href, { waitUntil: "domcontentloaded" });
      const buy = page
        .locator("#markets")
        .getByRole("button", { name: `Buy ${symbol} · 10`, exact: true });
      const row = buy.locator("xpath=ancestor::li");
      await buy.click();
      await expect.poll(() => receiptHeld, { timeout: 60_000 }).toBe(true);
      const receipt = await read.getTransactionReceipt(approvalHash);
      assert.equal(receipt!.status, 1);
      assert.equal(receipt!.from, original);
      assert.equal(receipt!.to, usdc.target);
      const transaction = await read.getTransaction(approvalHash);
      const log = receipt!.logs.find(
        (l) =>
          l.address === usdc.target &&
          l.topics[0] === usdc.interface.getEvent("Approval")!.topicHash,
      );
      const approval = usdc.interface.parseLog(present(log))!.args;
      assert.deepEqual(
        [approval.owner, approval.spender, approval.amount],
        [original, spender, spend],
      );
      leg.approval = {
        hash: receipt!.hash,
        from: receipt!.from,
        to: receipt!.to,
        nonce: transaction!.nonce,
        chainId: transaction!.chainId,
        status: receipt!.status,
        block: receipt!.blockNumber,
        blockHash: receipt!.blockHash,
        amountRaw: approval.amount,
      };
      const notice = page.getByRole("article", {
        name: `USDC approval for ${symbol}`,
        exact: true,
      });
      await expect(
        notice.getByLabel("Transaction hash", { exact: true }),
      ).toHaveText(approvalHash);
      await expect(notice).toContainText("Awaiting receipt");
      const event = variant === "account" ? "accountsChanged" : "chainChanged";
      if (variant === "account") activeAccount = second;
      else activeChain = otherNet.chainId;
      const value =
        variant === "account"
          ? [activeAccount]
          : `0x${activeChain.toString(16)}`;
      const listeners = await page.evaluate(
        ([event, value]) => window.changeWallet(event, value),
        [event, value] as const,
      );
      assert(listeners > 0, "Wallet event had no subscribers");
      leg.switch = {
        event,
        value,
        listeners,
        afterMinedBlock: receipt!.blockNumber,
      };
      receiptGate.resolve();
      await expect(row.getByRole("alert")).toContainText(
        "Quick Buy stopped after your wallet account or network changed.",
        { timeout: 60_000 },
      );
      await expect(notice).toContainText("Confirmed");
      await expect(
        notice.getByLabel("Transaction hash", { exact: true }),
      ).toHaveText(approvalHash);
      leg.ui = {
        message: await row.getByRole("alert").innerText(),
        notice: await notice.innerText(),
        rowBlock: await row.getAttribute("data-market-block"),
      };
      const key = activityKey(await journalScope({ manifest, provider: read }, asAddress(original)));
      leg.activity = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key)!).transactions,
        key,
      );
      assert.deepEqual(
        arrayValue(leg.activity).map((value) => {
          const { kind, hash, status } = recordValue(value);
          return { kind, hash, status };
        }),
        [{ kind: "approval", hash: approvalHash, status: "confirmed" }],
      );
      const end = await read.getBlock("latest");
      leg.after = {
        original: await balances(original, end!.number),
        second: await balances(second, end!.number),
      };
      assert.deepEqual(leg.after.original, {
        ...leg.before.original,
        allowanceRaw: spend,
        nonce: leg.before.original.nonce + 1,
      });
      assert.deepEqual(leg.after.second, leg.before.second);
      leg.fills = (
        await read.getLogs({
          address: spender,
          fromBlock: fixture!.number + 1,
          toBlock: end!.number,
          topics: [issuance.getEvent("DepositedQuote")!.topicHash],
        })
      ).map((log) => log.transactionHash);
      assert.deepEqual(leg.fills, []);
      leg.alternateEnd = blockId(await other.getBlock("latest"));
      assert.deepEqual(
        leg.alternateEnd,
        leg.alternateStart,
        "Transaction mined on the alternate network",
      );
      assert.equal(
        leg.requests.filter((r) => r.method === "eth_sendTransaction").length,
        1,
      );
      leg.swapRequests = leg.requests.filter(
        (r) =>
          r.method === "eth_sendTransaction" &&
          getAddress(present(r.to)) === spender,
      ).length;
      assert.equal(leg.swapRequests, 0);
      leg.status = "passed";
    } catch (error) {
      leg.error =
        error && typeof error === "object" && "stack" in error
          ? error.stack
          : undefined;
      leg.messages = await page
        .locator('[role="alert"],[role="status"]')
        .allTextContents()
        .catch(() => []);
      throw error;
    } finally {
      receiptGate.resolve();
      try {
        await page.screenshot({
          path: path.join(dir, `${variant}.png`),
          timeout: 10_000,
        });
        await context.tracing.stop({
          path: path.join(dir, `${variant}-trace.zip`),
        });
      } finally {
        await context.close();
        assert(await read.send("evm_revert", [snapshot]));
        assert.equal((await read.getBlock("latest"))!.hash, fixture!.hash);
      }
    }
  }
  report.status = "passed";
} catch (error) {
  report.error =
    error && typeof error === "object" && "stack" in error
      ? error.stack
      : undefined;
  throw error;
} finally {
  await browser?.close();
  for (const rpc of [read, wallet, other, app]) rpc.destroy();
  await writeFile(
    path.join(dir, "result.json"),
    JSON.stringify(
      report,
      (_, v) => (typeof v === "bigint" ? String(v) : v),
      2,
    ) + "\n",
  );
  console.log(`W3 ${report.status}. Evidence in ${dir}`);
}

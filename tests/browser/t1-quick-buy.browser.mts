import { browserPage } from "../helpers/browser-runtime.cts";
import { blockRef } from "../helpers/block-ref.cts";
import type { Block } from "ethers";
type Submission = {
  method: string;
  from: string;
  to: string;
  data: string;
  value: string;
  nonce?: string | number;
  chainId?: string | number;
  hash?: string;
  block?: number;
};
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
import { loadLiveLibrary, forkVenueAdapter } from "../fork/cases/fixture.mts";
import { readFixtureConfig } from "../fork/cases/config.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { Contract, getAddress, Interface, JsonRpcProvider } from "ethers";

// FRONTEND_URL and RPC_URL must point to the same disposable fork.
// Account #2 needs at least 200 USDC and zero Quick Buy allowance at the start.
const origin = new URL(present(process.env.FRONTEND_URL));
const walletUrl = new URL(present(process.env.RPC_URL));
for (const url of [origin, walletUrl]) {
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.protocol, "http:");
}
const dir = path.resolve(
  process.env.EVIDENCE_DIR || `qa-evidence/T1-${Date.now()}`,
);
await mkdir(dir, { recursive: true });
const rpc = new JsonRpcProvider(walletUrl.href, undefined, {
  cacheTimeout: -1,
});
const erc20 = new Interface([
  "function decimals() view returns(uint8)",
  "function symbol() view returns(string)",
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
]);
const registry = new Interface([
  "function vaultOf(address) view returns(address)",
  "event PortfolioLaunched(address indexed creator,address indexed vault,address indexed token,bytes32 poolId,uint256 outstandingSupply,uint256 creatorShares,bytes32 venue)",
]);
const spend = 100_000_000n;
const tokenAddress = getAddress(
  process.env.TEST_MARKET_TOKEN || "0xCc499C6f0B3682d72e8F3406609b1044Da30CCCc",
);
const report: {
  id: string;
  status: string;
  revision: string;
  origin: string;
  rpc: string;
  token: string;
  amountPerBuyRaw: bigint;
  buys: Array<{
    number: number;
    before: {
      block: number;
      usdcRaw: bigint;
      tokenRaw: bigint;
      allowanceRaw: bigint;
    };
    initialQuote: { block: number; shares: bigint };
    atApproval?: {
      block: number;
      usdcRaw: bigint;
      tokenRaw: bigint;
      allowanceRaw: bigint;
    };
    freshQuote?: { block: number; shares: bigint };
    signedMinimumRaw?: bigint;
    after?: {
      block: number;
      usdcRaw: bigint;
      tokenRaw: bigint;
      allowanceRaw: bigint;
    };
    fill?: {
      index: number;
      buyer: string;
      token: unknown;
      spentRaw: unknown;
      receivedRaw: unknown;
    };
    approvalHash?: unknown;
    swapHash?: unknown;
    ui?: string;
    rowBlock?: string | null;
  }>;
  submissions: Submission[];
  error?: string;
  ui?: string[];
  venue?: string;
  factory?: string;
  symbol?: string;
  vault?: unknown;
  poolId?: unknown;
  account?: string;
  chainId?: number;
  spender?: string | import("ethers").Addressable;
  settlement?: string | import("ethers").Addressable;
  settlementDecimals?: number;
  tokenDecimals?: number;
  upstream?: { number: unknown; hash: unknown };
  deployment?: { number: unknown; hash: unknown };
  fixtureHead?: { number: unknown; hash: unknown };
} = {
  id: "T1",
  status: "running",
  revision:
    process.env.APP_REVISION ||
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  origin: origin.origin,
  rpc: walletUrl.origin,
  token: tokenAddress,
  amountPerBuyRaw: spend,
  buys: [],
  submissions: [],
};
const blockId = ({ number, hash }: Block) => ({ number, hash });
let browser, context, page;
try {
  const { configured, manifest, localWalletRpc } =
    await readFixtureConfig(origin);
  Object.assign(report, {
    venue: manifest.venue,
    factory: manifest.contracts.factory,
  });
  assert(configured);
  assert.equal(new URL(localWalletRpc).href, walletUrl.href);
  assert.equal(manifest.chainId, 31337);
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  await rpc.send("anvil_nodeInfo", []);
  const deployment = await rpc.getBlock(manifest.deploymentBlock);
  const appBlock = await (
    await fetch(new URL("/api/rpc", origin), {
      method: "POST",
      headers: { Origin: origin.origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBlockByNumber",
        params: ["0x" + deployment!.number.toString(16), false],
      }),
    })
  ).json();
  assert.equal(
    appBlock.result?.hash,
    deployment!.hash,
    "App and wallet must recognize the same local deployment",
  );
  const issueVault = await issuanceVault(manifest, rpc, tokenAddress);
  const spender = issueVault.target;
  const lib = await loadLiveLibrary();
  const back = new lib.LiveBackend(
    manifest,
    rpc,
    () => rpc.getSigner(2),
    forkVenueAdapter(lib, manifest.venue, origin),
  );
  const usdc = new Contract(manifest.settlementToken, erc20, rpc);
  const token = new Contract(tokenAddress, erc20, rpc);
  const account = (await rpc.getSigner(2)).address;
  const head = await rpc.getBlock("latest");
  const logs = await rpc.getLogs({
    address: manifest.contracts.factory,
    fromBlock: manifest.deploymentBlock,
    toBlock: head!.number,
    topics: registry.encodeFilterTopics("PortfolioLaunched", [
      null,
      null,
      tokenAddress,
    ]),
  });
  assert.equal(
    logs.length,
    1,
    "Expected one registered market creation for this token",
  );
  const { poolId, vault } = registry.parseLog(logs[0])!.args;
  const factory = new Contract(manifest.contracts.factory, registry, rpc);
  assert.equal(await factory.vaultOf(tokenAddress), vault);
  const symbol = await token.symbol();
  const decimals = Number(await usdc.decimals());
  assert.equal(decimals, 6);
  Object.assign(report, {
    symbol,
    vault,
    poolId,
    account,
    chainId: 31337,
    spender,
    settlement: usdc.target,
    settlementDecimals: decimals,
    tokenDecimals: Number(await token.decimals()),
    upstream: blockId(present(await rpc.getBlock(68001374))),
    deployment: blockId(present(deployment)),
    fixtureHead: blockId(present(head)),
  });
  async function balances(blockTag: number) {
    const at = { blockTag };
    const [usdcRaw, tokenRaw, allowanceRaw] = await Promise.all([
      usdc.balanceOf(account, at),
      token.balanceOf(account, at),
      usdc.allowance(account, spender, at),
    ]);
    return { block: blockTag, usdcRaw, tokenRaw, allowanceRaw };
  }
  assert(
    (await balances(head!.number)).usdcRaw >= 2n * spend,
    "Fund Anvil account #2 with at least 200 USDC",
  );
  assert.equal(
    (await balances(head!.number)).allowanceRaw,
    0n,
    "Reset the trader allowance to zero before starting T1",
  );
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE,
  });
  context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  page = await browserPage(context.newPage());
  page.setDefaultTimeout(60_000);
  let connected = false;
  await page.exposeFunction(
    "testWallet",
    async ({ method, params = [] }: WalletRequest) => {
      if (method === "eth_accounts") return connected ? [account] : [];
      if (method === "eth_requestAccounts") {
        connected = true;
        return [account];
      }
      if (method === "eth_sendTransaction") {
        const { from, to, data, value, nonce, chainId } = transactionEnvelope(
          params[0],
        );
        const request: Submission = {
          method,
          from,
          to,
          data,
          value: value || "0x0",
          nonce,
          chainId,
        };
        report.submissions.push(request);
        assert(connected);
        assert.equal(getAddress(from), account);
        assert([usdc.target, spender].includes(getAddress(to)));
        assert.equal(BigInt(request.value), 0n);
        request.hash = await rpc.send(method, params);
        return request.hash;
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
    window.ethereum = { request: (args) => window.testWallet(args) };
  });
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("button", { name: /Quick buy\s*10 USDC/i })
    .first()
    .click();
  const settings = page.getByRole("dialog", { name: "Quick buy", exact: true });
  await settings.getByRole("button", { name: "100", exact: true }).click();
  await settings.getByRole("button", { name: "1%", exact: true }).click();
  await page
    .getByRole("button", { name: /Quick buy\s*100 USDC/i })
    .first()
    .click();
  const buy = page
    .getByRole("button", { name: `Buy ${symbol} · 100`, exact: true })
    .first();
  for (let n = 1; n <= 2; n++) {
    const beforeBlock = await rpc.getBlock("latest");
    const first = await back.quoteNativeDeposit(
      tokenAddress,
      spend,
      blockRef(beforeBlock),
    );
    const initialIssuance = await issuanceState(
      issueVault,
      beforeBlock!.number,
    );
    const leg: {
      number: number;
      before: {
        block: number;
        usdcRaw: bigint;
        tokenRaw: bigint;
        allowanceRaw: bigint;
      };
      initialQuote: { block: number; shares: bigint };
      atApproval?: {
        block: number;
        usdcRaw: bigint;
        tokenRaw: bigint;
        allowanceRaw: bigint;
      };
      freshQuote?: { block: number; shares: bigint };
      signedMinimumRaw?: bigint;
      after?: {
        block: number;
        usdcRaw: bigint;
        tokenRaw: bigint;
        allowanceRaw: bigint;
      };
      fill?: {
        index: number;
        buyer: string;
        token: unknown;
        spentRaw: unknown;
        receivedRaw: unknown;
      };
      approvalHash?: unknown;
      swapHash?: unknown;
      ui?: string;
      rowBlock?: string | null;
    } = {
      number: n,
      before: await balances(beforeBlock!.number),
      initialQuote: { block: beforeBlock!.number, shares: first!.shares },
    };
    report.buys.push(leg);
    assert.equal(leg.before.allowanceRaw, 0n);
    const start = report.submissions.length;
    await buy.click();
    await expect
      .poll(
        () => report.submissions.slice(start).filter((s) => s.hash).length,
        { timeout: 90_000 },
      )
      .toBe(2);
    const [approval, swap] = report.submissions.slice(start);
    const receipts = await Promise.all(
      [approval, swap].map(async (request) => {
        const receipt = await rpc.waitForTransaction(
          stringValue(request.hash),
          1,
          30_000,
        );
        const tx = await rpc.getTransaction(stringValue(request.hash));
        Object.assign(request, {
          nonce: tx!.nonce,
          chainId: Number(tx!.chainId),
          block: receipt!.blockNumber,
          blockHash: receipt!.blockHash,
          status: receipt!.status,
        });
        assert.equal(receipt!.status, 1);
        assert.equal(receipt!.from, account);
        assert.equal(receipt!.to, getAddress(stringValue(request.to)));
        assert.equal(tx!.data, request.data);
        return receipt;
      }),
    );
    const [approvalReceipt, swapReceipt] = receipts;
    assert.equal(approvalReceipt!.to, usdc.target);
    assert.equal(swapReceipt!.to, spender);
    assert.equal(swap.nonce, Number(approval.nonce) + 1);
    assert(approval.block !== undefined && swap.block !== undefined);
    assert(approval.block < swap.block);
    const [approvedSpender, approvedRaw] = erc20.decodeFunctionData(
      "approve",
      stringValue(approval.data),
    );
    assert.equal(approvedSpender, spender);
    assert.equal(approvedRaw, spend);
    leg.atApproval = await balances(approval.block);
    assert.deepEqual(leg.atApproval, {
      ...leg.before,
      block: approval.block,
      allowanceRaw: spend,
    });
    const [minimum, input, deadline] = issuance.decodeFunctionData(
      "depositQuote",
      stringValue(swap.data),
    );
    assert.equal(input, spend);
    const approvedBlock = await rpc.getBlock(approval.block);
    const fresh = await back.quoteNativeDeposit(
      tokenAddress,
      spend,
      blockRef(approvedBlock),
    );
    leg.freshQuote = { block: approvedBlock!.number, shares: fresh!.shares };
    const expectedMinimum =
      ((first!.shares > fresh!.shares ? first!.shares : fresh!.shares) *
        9900n) /
      10000n;
    assert.equal(
      minimum,
      expectedMinimum,
      "Signed quantity preserves initial and fresh 1% minimum",
    );
    assert(deadline > approvedBlock!.timestamp);
    leg.signedMinimumRaw = minimum;
    const fills = swapReceipt!.logs.filter(
      (l) =>
        l.address === spender &&
        l.topics[0] === issuance.getEvent("DepositedQuote")!.topicHash,
    );
    assert.equal(fills.length, 1);
    const fill = issuance.parseLog(fills[0])!.args;
    assert.equal(fill.holder, account);
    assert(fill.spent > 0n && fill.spent <= spend);
    leg.after = await balances(swap.block);
    leg.fill = {
      index: fills[0].index,
      buyer: fill.holder,
      token: fill.token,
      spentRaw: fill.spent,
      receivedRaw: fill.shares,
    };
    leg.approvalHash = approval.hash;
    leg.swapHash = swap.hash;
    assert.equal(leg.before.usdcRaw - leg.after.usdcRaw, fill.spent);
    assert.equal(leg.after.tokenRaw - leg.before.tokenRaw, fill.shares);
    assert.equal(fill.shares, minimum);
    assertIssuance(
      initialIssuance,
      await issuanceState(issueVault, swap.block),
      fill.shares,
    );
    assert.equal(leg.after.allowanceRaw, 0n);
    const message = page
      .getByText(new RegExp(`Issued .*Confirmed in block ${swap.block}\\b`))
      .first();
    await message.waitFor();
    leg.ui = await message.innerText();
    leg.rowBlock = await buy
      .locator("xpath=ancestor::li")
      .getAttribute("data-market-block");
    await page.screenshot({ path: path.join(dir, `buy-${n}.png`) });
    assert.equal(report.submissions.length, start + 2);
    if (n === 1) {
      const dismiss = page.getByRole("button", { name: "Dismiss transaction alert", exact: true });
      for (let remaining = await dismiss.count(); remaining > 0; remaining--) await dismiss.first().click();
    }
  }
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.error = String(error instanceof Error ? error.stack : error);
  if (page && !page.isClosed()) {
    report.ui = (
      await page.locator('[role="alert"],[role="status"]').allTextContents()
    ).filter(Boolean);
    await page
      .screenshot({ path: path.join(dir, "failure.png") })
      .catch(() => {});
  }
  throw error;
} finally {
  await writeFile(
    path.join(dir, "result.json"),
    JSON.stringify(
      report,
      (_, v) => (typeof v === "bigint" ? v.toString() : v),
      2,
    ) + "\n",
  );
  await browser?.close();
  rpc.destroy();
  console.log(`T1 ${report.status}. Evidence in ${dir}`);
}

import { observeAssetRows } from "../helpers/asset-observation.mts";
import { emptyCatalogSnapshot } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { transactionEnvelope } from "../helpers/wallet-request.cts";
import type { TransactionEnvelope } from "../helpers/browser-globals.js";
type WalletObservation = Omit<Partial<TransactionEnvelope>, "chainId"> & {
  method: string;
  wallet: string;
  hash?: string;
  block?: string;
};
import { present } from "../../scripts/lib/values.cts";
import { recordValue } from "../helpers/assert-values.cts";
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
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { chromium, expect } from "@playwright/test";
import {
  Contract,
  FetchRequest,
  JsonRpcProvider,
  getAddress,
  toQuantity,
} from "ethers";
import { ChildProcessByStdio } from "child_process";
import { Readable } from "stream";

// Use W1's dedicated FRONTEND_URL, RPC_URL and TEST_MARKET_TOKEN inputs.
// The driver starts and stops the second Anvil, and restores the funded fixture.
const origin = new URL(present(process.env.FRONTEND_URL));
const correctUrl = new URL(present(process.env.RPC_URL));
for (const url of [origin, correctUrl]) {
  assert.equal(
    url.href,
    `http://127.0.0.1:${url.port}/`,
    "Use dedicated loopback QA ports",
  );
}
const evidence = path.resolve(
  process.env.QA_EVIDENCE_DIR ?? `test-results/W2-${Date.now()}`,
);
await mkdir(evidence, { recursive: true });
const pin = JSON.parse(
  await readFile(
    new URL("../../contracts/config/base-fork.json", import.meta.url),
    "utf8",
  ),
);
const erc20 = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];
const tokenAddress = getAddress(present(process.env.TEST_MARKET_TOKEN));
const provider = (url: string | FetchRequest | undefined) =>
  new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
const app = provider(new URL("api/rpc", origin).href),
  correct = provider(correctUrl.href),
  read = provider(correctUrl.href);
const report: {
  scenario: string;
  status: string;
  revision: string;
  action: string;
  expected: string;
  token: string;
  requests: WalletObservation[];
  receipts: Array<{
    hash: string;
    block: number;
    blockHash: string;
    status: number;
  }>;
  before?: {
    block: number;
    usdcRaw: bigint;
    tokenRaw: bigint;
    allowanceRaw: bigint;
  };
  blocks?: {
    upstream: { number: unknown; hash: unknown };
    deployment: {
      number: number;
      app: string | null;
      mismatchedWallet: unknown;
    };
    quote: { number: number; app: string | null; mismatchedWallet: unknown };
  };
  beforeBlocked?: {
    app: {
      head: number;
      hash: string | null;
      nonce: number;
      pendingNonce: number;
    };
    wallet: {
      head: number;
      hash: string | null;
      nonce: number;
      pendingNonce: number;
    };
  };
  mismatchUI?: { message: string; rowBlock: string | null };
  afterBlocked?: {
    app: {
      head: number;
      hash: string | null;
      nonce: number;
      pendingNonce: number;
    };
    wallet: {
      head: number;
      hash: string | null;
      nonce: number;
      pendingNonce: number;
    };
  };
  after?: {
    block: number;
    usdcRaw: bigint;
    tokenRaw: bigint;
    allowanceRaw: bigint;
  };
  retryUI?: { message: string; rowBlock: string | null };
  error?: string;
  ui?: string[] | never[];
  venue?: string;
  factory?: string;
  account?: string;
  chainId?: unknown;
  router?: string | import("ethers").Addressable;
  decimals?: { usdc: number; token: number };
} = {
  scenario: "W2",
  status: "failed",
  revision: execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
    cwd: new URL("../../frontend", import.meta.url),
  }).trim(),
  action:
    "Click Quick Buy on a different fork with the same chain ID, correct the wallet RPC, then click Buy again.",
  expected:
    "The UI reports the hash mismatch before signing. The retry confirms one approval and one swap.",
  token: tokenAddress,
  requests: [],
  receipts: [],
};
let wrongNode: ChildProcessByStdio<null, Readable, null> | undefined,
  wrong: JsonRpcProvider | undefined,
  snapshot,
  browser,
  context,
  page;
try {
  const { configured, manifest, localWalletRpc } =
    await readFixtureConfig(origin);
  Object.assign(report, {
    venue: manifest.venue,
    factory: manifest.contracts.factory,
  });
  assert(configured && manifest.quickBuyRouter && manifest.usdtRouter);
  assert.equal(new URL(localWalletRpc).href, correctUrl.href);
  assert.equal(manifest.chainId, pin.chainId);
  const { forkConfig } = await read.send("anvil_nodeInfo", []);
  assert.equal(forkConfig?.forkBlockNumber, pin.blockNumber);
  assert(
    typeof forkConfig.forkUrl === "string" && forkConfig.forkUrl.length > 0,
    "The fixture must specify its upstream RPC",
  );
  const fixture = await read.getBlock("latest"),
    deployment = await read.getBlock(manifest.deploymentBlock);
  assert.equal((await read.getBlock(pin.blockNumber))!.hash, pin.blockHash);
  assert.equal(
    (await app.getBlock(deployment!.number))!.hash,
    deployment!.hash,
  );
  assert.equal((await app.getBlock(fixture!.number))!.hash, fixture!.hash);
  assert.equal((await app.getNetwork()).chainId, BigInt(pin.chainId));
  assert.equal((await read.getNetwork()).chainId, BigInt(pin.chainId));
  const account = (
    await correct.getSigner(Number(process.env.TEST_ACCOUNT_INDEX ?? 2))
  ).address;
  const usdc = new Contract(manifest.settlementToken, erc20, read),
    token = new Contract(tokenAddress, erc20, read);
  const issueVault = await issuanceVault(manifest, read, tokenAddress);
  const initialIssuance = await issuanceState(issueVault, fixture!.number);
  const router = issueVault.target,
    symbol = await token.symbol(),
    spend = 10_000_000n;
  Object.assign(report, {
    account,
    chainId: pin.chainId,
    router,
    decimals: {
      usdc: Number(await usdc.decimals()),
      token: Number(await token.decimals()),
    },
  });
  assert.equal(report.decimals!.usdc, 6);
  async function balances(blockTag: number) {
    const [usdcRaw, tokenRaw, allowanceRaw] = await Promise.all([
      usdc.balanceOf(account, { blockTag }),
      token.balanceOf(account, { blockTag }),
      usdc.allowance(account, router, { blockTag }),
    ]);
    return { block: blockTag, usdcRaw, tokenRaw, allowanceRaw };
  }
  const before = (report.before = await balances(fixture!.number));
  assert(
    before.usdcRaw >= spend && before.allowanceRaw === 0n,
    "W2 requires 10 USDC and zero router allowance",
  );
  snapshot = await correct.send("evm_snapshot", []);

  // A restored fixture can lack historical state. Fork the same upstream at the verified pin.
  wrongNode = spawn(
    "anvil",
    [
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--chain-id",
      String(pin.chainId),
      "--fork-url",
      forkConfig.forkUrl,
      "--fork-block-number",
      String(pin.blockNumber),
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  // A spawn error includes the full argument list, which can contain RPC credentials.
  wrongNode.once("error", () =>
    wrongNode!.stdout.destroy(new Error("Could not launch the second Anvil")),
  );
  for await (const line of createInterface({ input: wrongNode.stdout })) {
    const match = line.match(/Listening on 127\.0\.0\.1:(\d+)/);
    if (match) {
      wrong = provider("http://127.0.0.1:" + match[1]);
      break;
    }
  }
  assert(wrong, "The second Anvil did not start");
  assert.equal((await wrong.getNetwork()).chainId, BigInt(pin.chainId));
  assert.equal((await wrong.getBlock(pin.blockNumber))!.hash, pin.blockHash);
  await wrong.send("anvil_mine", [
    toQuantity(fixture!.number - pin.blockNumber),
  ]);
  const otherDeployment = await wrong.getBlock(deployment!.number),
    otherHead = await wrong.getBlock("latest");
  assert.equal(otherHead!.number, fixture!.number);
  assert.notEqual(otherDeployment!.hash, deployment!.hash);
  assert.notEqual(otherHead!.hash, fixture!.hash);
  report.blocks = {
    upstream: { number: pin.blockNumber, hash: pin.blockHash },
    deployment: {
      number: deployment!.number,
      app: deployment!.hash,
      mismatchedWallet: otherDeployment!.hash,
    },
    quote: {
      number: fixture!.number,
      app: fixture!.hash,
      mismatchedWallet: otherHead!.hash,
    },
  };
  async function chainState(rpc: JsonRpcProvider) {
    const head = await rpc.getBlock("latest");
    return {
      head: head!.number,
      hash: head!.hash,
      nonce: await rpc.getTransactionCount(account, head!.number),
      pendingNonce: await rpc.getTransactionCount(account, "pending"),
    };
  }
  report.beforeBlocked = {
    app: await chainState(read),
    wallet: await chainState(wrong),
  };
  let wallet = wrong;
  browser = await chromium.launch();
  context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  page = await browserPage(context.newPage());
  page.setDefaultTimeout(60000);
  const observedAssets = observeAssetRows(page);
  await page.route("**/api/assets?**", emptyCatalogPage);
  await page.route("**/api/v1/assets?*", emptyCatalogSnapshot);
  await page.exposeFunction(
    "requestLocalWallet",
    async ({ method, params = [] }: WalletRequest) => {
      const rpc = wallet,
        request: WalletObservation = {
          method,
          wallet: rpc === wrong ? "mismatched" : "corrected",
        };
      report.requests.push(request);
      if (method === "eth_accounts" || method === "eth_requestAccounts")
        return [account];
      if (method === "eth_sendTransaction") {
        const tx = Object.assign(request, transactionEnvelope(params[0]));
        assert.equal(
          rpc,
          correct,
          "Unexpected wallet signing request on the mismatched fork",
        );
        assert.equal(getAddress(tx.from), account);
        assert.equal(BigInt(tx.value), 0n);
        const to = getAddress(tx.to);
        if (to === usdc.target) {
          const [spender, value] = usdc.interface.decodeFunctionData(
            "approve",
            tx.data,
          );
          assert.equal(spender, router);
          assert.equal(value, spend);
        } else {
          assert.equal(to, router);
          const [quantity, amount] = issuance.decodeFunctionData(
            "depositQuote",
            tx.data,
          );
          assert(quantity > 0n);
          assert.equal(amount, spend);
        }
        request.hash = await rpc.send(method, params);
        return request.hash;
      }
      assert(
        /^eth_(?:chainId|blockNumber|get\w+|estimateGas|call|feeHistory|gasPrice|maxPriorityFeePerGas)$/.test(
          method,
        ),
        method,
      );
      const response = await rpc.send(method, params);
      if (method === "eth_getBlockByNumber")
        Object.assign(request, { block: params[0], hash: response?.hash });
      return response;
    },
  );
  await page.addInitScript(() => {
    window.ethereum = { request: (args) => window.requestLocalWallet(args) };
  });
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  const buy = page
    .locator("#markets")
    .getByRole("button", { name: `Buy ${symbol} · 10`, exact: true });
  const row = buy.locator("xpath=ancestor::li"),
    alert = row.getByRole("alert");
  await buy.click();
  await expect(alert).toContainText(
    `Wallet fork mismatch at block ${fixture!.number}`,
    { timeout: 60000 },
  );
  report.mismatchUI = {
    message: await alert.innerText(),
    rowBlock: String((await observedAssets.market(row, token.target.toString(), fixture!.number, read)).block.number),
  };
  assert(
    report.requests.some(
      (request) =>
        request.wallet === "mismatched" &&
        request.block === toQuantity(fixture!.number) &&
        request.hash === otherHead!.hash,
    ),
  );
  assert.equal(
    report.requests.filter((r) => r.method === "eth_sendTransaction").length,
    0,
  );
  report.afterBlocked = {
    app: await chainState(read),
    wallet: await chainState(wrong),
  };
  assert.deepEqual(report.afterBlocked, report.beforeBlocked);
  assert.deepEqual(await balances(report.afterBlocked.app.head), before);
  await page.screenshot({ path: path.join(evidence, "mismatch.png") });

  wallet = correct;
  await buy.click();
  const status = row.getByRole("status");
  await expect(status).toContainText(/Issued .*Confirmed in block/, {
    timeout: 60000,
  });
  const submissions = report.requests.filter(
    (r) => r.method === "eth_sendTransaction",
  );
  assert.deepEqual(
    submissions.map((r) => getAddress(present(r.to))),
    [usdc.target, router],
  );
  for (const submission of submissions) {
    const receipt = await read.getTransactionReceipt(present(submission.hash)),
      tx = await read.getTransaction(present(submission.hash));
    Object.assign(submission, {
      nonce: tx!.nonce,
      chainId: Number(tx!.chainId),
    });
    assert.equal(receipt!.status, 1);
    assert.equal(receipt!.from, account);
    assert.equal(receipt!.to, getAddress(present(submission.to)));
    assert.equal(Number(tx!.chainId), pin.chainId);
    report.receipts.push({
      hash: receipt!.hash,
      block: receipt!.blockNumber,
      blockHash: receipt!.blockHash,
      status: receipt!.status,
    });
  }
  const swap = report.receipts[1];
  report.after = await balances(swap.block);
  const rc = await read.getTransactionReceipt(swap.hash);
  const fills = rc!.logs.filter(
    (l) =>
      l.address === router &&
      l.topics[0] === issuance.getEvent("DepositedQuote")!.topicHash,
  );
  assert.equal(fills.length, 1);
  const fill = issuance.parseLog(fills[0])!.args;
  assert.equal(fill.holder, account);
  assert.equal(before.usdcRaw - report.after.usdcRaw, fill.spent);
  assert(fill.spent > 0n && fill.spent <= spend);
  assert.equal(report.after.tokenRaw - before.tokenRaw, fill.shares);
  assertIssuance(
    initialIssuance,
    await issuanceState(issueVault, swap.block),
    fill.shares,
  );
  assert.equal(report.after.allowanceRaw, 0n);
  assert(report.after.tokenRaw > before.tokenRaw);
  assert.deepEqual(await chainState(wrong), report.beforeBlocked.wallet);
  await expect(status).toContainText(`Confirmed in block ${swap.block}`);
  const visibleMarket = await observedAssets.market(row, token.target.toString(), swap.block, read);
  report.retryUI = {
    message: await status.innerText(),
    rowBlock: String(visibleMarket.block.number),
  };
  await page.screenshot({ path: path.join(evidence, "retry.png") });
  report.status = "passed";
} catch (error) {
  report.error = String(
    (error && typeof error === "object" && "stack" in error
      ? error.stack
      : undefined) ?? error,
  );
  if (page)
    report.ui = await page
      .locator('[role="alert"],[role="status"]')
      .allTextContents()
      .catch(() => []);
  throw error;
} finally {
  try {
    if (context)
      await context.tracing.stop({ path: path.join(evidence, "trace.zip") });
  } finally {
    await browser?.close();
    wrong?.destroy();
    wrongNode?.kill();
    try {
      if (snapshot)
        assert(
          await correct.send("evm_revert", [snapshot]),
          "Could not restore the W2 fixture",
        );
    } finally {
      read.destroy();
      correct.destroy();
      app.destroy();
      await writeFile(
        path.join(evidence, "result.json"),
        JSON.stringify(
          report,
          (_, v) => (typeof v === "bigint" ? v.toString() : v),
          2,
        ) + "\n",
      );
      console.log(`W2 ${report.status} · ${evidence}`);
    }
  }
}

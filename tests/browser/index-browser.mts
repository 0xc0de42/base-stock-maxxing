import { requiredEnv } from "../../scripts/lib/values.cts";
import { browserPage } from "../helpers/browser-runtime.cts";
import type { WalletRequest } from "../helpers/browser-globals.js";
import { transactionEnvelope } from "../helpers/wallet-request.cts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { Contract, JsonRpcProvider, getAddress } from "ethers";
import { WalletListener } from "../helpers/browser-globals.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const origin = new URL(process.env.FRONTEND_URL || "http://127.0.0.1:3277");
const endpoint = new URL(
  requiredEnv("RPC_URL"),
);
for (const u of [origin, endpoint])
  assert.equal(u.href, `http://127.0.0.1:${u.port}/`);
const dir = path.resolve(
  process.env.EVIDENCE_DIR || path.join(root, "test-results/deposit-index"),
);
await mkdir(dir, { recursive: true });
const rpc = new JsonRpcProvider(endpoint.href, undefined, { cacheTimeout: -1 });
const browser = await chromium.launch();
let snapshot;
const evidence: {
  status: string;
  requests: Array<{
    from: string;
    to: string;
    chainId?: string;
    data: string;
    value: string;
    gas?: string;
    gasPrice?: string;
    nonce?: string;
    method: "eth_sendTransaction";
  }>;
  pageErrors: Array<string>;
  walletChange?: {
    approvalHash: string;
    original: unknown;
    second: unknown;
    creationRequests: number;
    stoppedAfterApproval: true;
  };
  error?: {};
} = { status: "failed", requests: [], pageErrors: [] };
try {
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  const { manifest } = await (
    await fetch(new URL("/api/config", origin))
  ).json();
  assert.equal(manifest.issuanceModel, "deposit");
  snapshot = await rpc.send("evm_snapshot", []);
  const [original, second] = (await rpc.send("eth_accounts", []))
    .slice(2, 4)
    .map(getAddress);
  let current = original,
    approvalHash = "",
    switched = false;
  const token = new Contract(
    manifest.settlementToken,
    [
      "function approve(address,uint256) returns(bool)",
      "function allowance(address,address) view returns(uint256)",
    ],
    rpc,
  );
  assert.equal(
    await token.allowance(original, manifest.contracts.factory),
    0n,
    "Fresh demo fixture should have no factory approval remaining",
  );
  const page = await browserPage(
    browser.newPage({
      viewport: { width: 1280, height: 1100 },
    }),
  );
  page.setDefaultTimeout(120000);
  page.on("pageerror", (e) => evidence.pageErrors.push(e.message));
  await page.exposeFunction(
    "indexWallet",
    async ({ method, params = [] }: WalletRequest) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts")
        return [current];
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_sendTransaction") {
        const tx = transactionEnvelope(params[0]);
        evidence.requests.push({ method, ...tx });
        assert.equal(
          evidence.requests.length,
          1,
          "Wallet change must prevent portfolio submission",
        );
        assert.equal(getAddress(tx.to), manifest.settlementToken);
        const [spender, amount] = token.interface.decodeFunctionData(
          "approve",
          tx.data,
        );
        assert.equal(getAddress(spender), manifest.contracts.factory);
        assert.equal(amount, 850000000n);
        approvalHash = await rpc.send(method, params);
        return approvalHash;
      }
      const value = await rpc.send(method, params);
      if (
        method === "eth_getTransactionReceipt" &&
        params[0] === approvalHash &&
        value?.status === "0x1" &&
        !switched
      ) {
        switched = true;
        current = second;
        await page.evaluate(
          (account) => window.indexChangeAccount(account),
          second,
        );
      }
      return value;
    },
  );
  await page.addInitScript(() => {
    const handlers = new Map();
    window.ethereum = {
      request: (args) => window.indexWallet(args),
      on: (event, fn) => {
        const list = handlers.get(event) || [];
        list.push(fn);
        handlers.set(event, list);
      },
      removeListener: (event, fn) =>
        handlers.set(
          event,
          (handlers.get(event) || []).filter((v: WalletListener) => v !== fn),
        ),
    };
    window.indexChangeAccount = (account) => {
      for (const fn of handlers.get("accountsChanged") || []) fn([account]);
    };
  });
  await page.goto(origin.href);
  await page
    .getByRole("button", { name: "Create portfolio", exact: true })
    .click();
  await page
    .getByLabel("Portfolio name", { exact: true })
    .fill("Browser Deposit Portfolio");
  await page.getByLabel("Portfolio symbol", { exact: true }).fill("BDP");
  await expect(
    page.getByRole("button", { name: "Launch portfolio", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByText("Maximum USDC spend", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Estimated shares to your wallet", { exact: true }),
  ).toBeVisible();
  for (const label of [
    "Initial outstanding shares",
    "Initial backing per share",
    "Creator allocation",
    "Reserve and creator share purchase",
    "Buy fee",
    "Sell fee",
  ])
    await expect(page.getByText(label, { exact: true })).toHaveCount(0);
  const text = await page.locator("main").innerText();
  assert(text.includes("850 USDC"));
  assert(text.includes("USDC / WETH route"));
  assert(text.includes("V4 route"));
  await page.screenshot({
    path: path.join(dir, "create-portfolio.png"),
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "Launch portfolio", exact: true })
    .click();
  await expect.poll(() => switched).toBe(true);
  await expect(page.locator("main").getByRole("alert")).toContainText(
    /Wallet changed|wallet.*changed/i,
    { timeout: 30000 },
  );
  assert.equal(evidence.requests.length, 1);
  assert.equal((await rpc.getTransactionReceipt(approvalHash))!.status, 1);
  evidence.walletChange = {
    approvalHash,
    original,
    second,
    creationRequests: 0,
    stoppedAfterApproval: true,
  };
  assert.deepEqual(evidence.pageErrors, []);
  evidence.status = "passed";
} catch (error) {
  evidence.error =
    (error && typeof error === "object" && "stack" in error
      ? error.stack
      : undefined) || String(error);
  throw error;
} finally {
  await browser.close();
  if (snapshot) assert.equal(await rpc.send("evm_revert", [snapshot]), true);
  await writeFile(
    path.join(dir, "browser.json"),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  rpc.destroy();
}

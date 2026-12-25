import { browserPage } from "../helpers/browser-runtime.cts";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";
import { WalletRequest } from "../helpers/browser-globals.js";

// Drive wallet events between signatures and receipt callbacks without relying on mining timing.
const frontend = fileURLToPath(new URL("../../frontend/", import.meta.url));
const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const first = address(1),
  second = address(2),
  token = address(3);
const bundle = await build({
  absWorkingDir: frontend,
  platform: "browser",
  bundle: true,
  format: "iife",
  write: false,
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [
    {
      name: "controlled-quick-buy",
      setup(build) {
        build.onResolve({ filter: /^\.\.\/index\/quickBuy$/ }, () => ({
          path: "quickBuy",
          namespace: "fixture",
        }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents:
            "export const runIndexQuickBuy = (...args) => window.runIndexQuickBuy(...args);",
        }));
      },
    },
  ],
  stdin: {
    resolveDir: frontend,
    loader: "tsx",
    contents: `
    import {createRoot} from "react-dom/client";
    import {useWallet} from "./src/fusion/live/wallet";
    import {QuickBuyAlerts, useListQuickBuy} from "./src/fusion/live/QuickBuyAlerts";
    import {activityKey} from "./src/fusion/live/activity";
    import {journalScope} from "./src/fusion/live/journal";
    const manifest = {chainId: 31337, deploymentBlock: 5, issuanceModel: "deposit", executionVersion: 2, contracts: {factory: "${token}"}, settlementToken: "${first}"};
    const other = {...manifest, contracts: {factory: "${address(9)}"}};
    const provider = {
      getNetwork: async () => ({chainId: 31337n}),
      getBlock: async number => ({number, hash: sessionStorage.getItem("fork") ?? "${hash(20)}"}),
      getTransactionReceipt: async () => null,
    };
    const client = {manifest, provider}, earlier = {manifest: other, provider};
    journalScope({manifest: other, provider}, "${second}").then(scope => sessionStorage.setItem("secondKey", activityKey(scope)));
    function App() {
      const wallet = useWallet(31337);
      const {quickBuy, alerts, dismiss} = useListQuickBuy(manifest, provider, wallet, undefined, client, [earlier]);
      window.buyWith = (amount, slippage) => quickBuy.buy({factory: other.contracts.factory, token: "${token}", symbol: "TEST", amount, slippage});
      window.buy = () => window.buyWith("10", "1");
      return <><div key={wallet.account}><button onClick={window.buy} disabled={quickBuy.busy}>Buy</button><p>{quickBuy.feedback?.message}</p></div>
        <QuickBuyAlerts alerts={alerts} dismiss={dismiss}/></>;
    }
    createRoot(document.querySelector("main")).render(<App/>);
  `,
  },
});
const browser = await chromium.launch();
try {
  const page = await browserPage(browser.newPage());
  await page.route("http://localhost/quick-buy-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><main></main>",
    }),
  );
  await page.goto("http://localhost/quick-buy-test");
  await page.evaluate(
    ({ first, approval, swap, replacement, factory }) => {
      let accounts: unknown = [],
        chain = "0x1";
      const events = new Map();
      const requests: string[] = [];
      window.quickBuyRequests = requests;
      window.changeAccount = (account) => {
        accounts = [account];
        events.get("accountsChanged")(accounts);
      };
      window.ethereum = {
        on: (name, listener) => events.set(name, listener),
        removeListener: (name) => events.delete(name),
        request: async ({ method, params }) => {
          requests.push(method);
          if (method === "eth_accounts") return accounts;
          if (method === "eth_chainId") return chain;
          if (method === "eth_requestAccounts") {
            window.changeAccount(first);
            return accounts;
          }
          if (method === "wallet_switchEthereumChain") {
            chain = params[0].chainId;
            events.get("chainChanged")(chain);
            return null;
          }
          throw new Error(method);
        },
      };
      window.calls = 0;
      window.runIndexQuickBuy = async (client, _input, _signer, report, isCurrent) => {
        if (client.manifest.contracts.factory !== factory)
          throw new Error("Quick Buy lost the originating factory");
        window.calls++;
        report({
          kind: "approval",
          stage: "approval_confirming",
          hash: approval,
        });
        await new Promise((resolve) => {
          window.confirmApproval = resolve;
        });
        report({
          kind: "approval",
          stage: "success",
          hash: approval,
          transactionStatus: "confirmed",
        });
        if (!isCurrent()) throw new Error("Wallet changed");
        report({ kind: "swap", stage: "confirming", hash: swap });
        await new Promise((resolve) => {
          window.replace = resolve;
        });
        report({
          kind: "swap",
          stage: "replaced",
          hash: replacement,
          replacedHash: swap,
          transactionStatus: "confirmed",
        });
        report({
          kind: "swap",
          stage: "success",
          hash: replacement,
          transactionStatus: "confirmed",
        });
        return {
          kind: "ok",
          value: {
            received: 120n,
            decimals: 2,
            blockNumber: 3,
            hash: replacement,
            spent: 10_000_000n,
            refund: 0n,
            issuance: true,
          },
        };
      };
    },
    { first, factory: address(9), approval: hash(1), swap: hash(2), replacement: hash(3) },
  );
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const buy = page.getByRole("button", { name: "Buy", exact: true });
  await buy.waitFor();
  await page.waitForFunction(() =>
    window.quickBuyRequests.includes("eth_accounts"),
  );
  // Refused terms show their message and never reach the wallet. The next buy still works.
  for (const [amount, slippage, message] of [
    ["0", "1", "USDC amount must be a positive raw-unit bigint"],
    ["1.2.3", "1", "Enter a nonnegative decimal amount"],
    ["10", "20.01", "Slippage must be 20% or less."],
  ]) {
    await page.evaluate(([amount, slippage]) => window.buyWith(amount, slippage), [amount, slippage]);
    await expect(page.getByText(message, { exact: true })).toBeVisible();
    await expect(buy).toBeEnabled();
  }
  assert.equal(await page.evaluate(() => window.calls), 0);
  assert.deepEqual(
    await page.evaluate(() =>
      window.quickBuyRequests.filter((x: string) => x === "eth_requestAccounts" || x.startsWith("wallet_")),
    ),
    [],
  );
  await page.evaluate(() => {
    window.buy();
    window.buy();
  });
  const approval = page.getByRole("article", {
    name: "USDC approval for TEST",
  });
  await expect(approval).toContainText(hash(1));
  assert.equal(await page.evaluate(() => window.calls), 1);
  assert.deepEqual(
    await page.evaluate(() =>
      window.quickBuyRequests.filter((x: string) => x.startsWith("wallet_")),
    ),
    ["wallet_switchEthereumChain"],
  );
  await page.evaluate((account) => window.changeAccount(account), second);
  await page.evaluate(() => window.confirmApproval());
  await expect(approval).toContainText("Confirmed");
  await expect(
    page.getByText(/Quick Buy stopped after your wallet account/),
  ).toBeVisible();
  const swap = page.getByRole("article", { name: "Quick Buy TEST" });
  await expect(swap).toHaveCount(0);

  await buy.click();
  await expect(approval).toHaveCount(2);
  await expect(approval.first()).toContainText("waiting for confirmation");
  await expect(approval.last()).toContainText("Confirmed");
  await approval.last().getByRole("button", { name: "Dismiss transaction alert" }).click();
  await expect(approval).toContainText("waiting for confirmation");
  await approval
    .getByRole("button", { name: "Dismiss transaction alert" })
    .click();
  await page.evaluate(() => window.confirmApproval());
  await expect(swap).toContainText(hash(2));
  await expect(approval).toHaveCount(0);
  await page.evaluate(() => window.replace());
  await expect(swap).toContainText("Confirmed");
  await expect(swap.getByLabel("Transaction hash", { exact: true })).toHaveText(
    hash(3),
  );
  await expect(swap).toContainText("Original hash " + hash(2));
  await expect(page.getByText(/Issued 1.2 TEST/)).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  const scope = await page.evaluate(() => sessionStorage.getItem("secondKey"));
  assert(scope);
  const saved = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key)!),
    scope,
  );
  assert.equal(saved.transactions[0].hash, hash(3));
  assert.equal(saved.transactions[0].marketToken, token);
  await page.evaluate(
    ({ key, token, tx }) =>
      localStorage.setItem(
        key,
        JSON.stringify({
          transactions: [
            {
              kind: "quickBuy",
              status: "pending",
              hash: tx,
              at: Date.now(),
              marketToken: token,
            },
          ],
        }),
      ),
    { key: scope, token, tx: hash(4) },
  );
  await buy.click();
  await expect(
    page.getByText(
      "Previous Quick Buy transaction is awaiting confirmation: " + hash(4),
    ),
  ).toBeVisible();
  assert.equal(await page.evaluate(() => window.calls), 2);
  // Keep the app, account, manifest, provider and token mounted across a fork reset.
  await page.evaluate(
    ({ key, fork }) => {
      localStorage.setItem(key, localStorage.getItem(sessionStorage.getItem("secondKey")!)!);
      sessionStorage.setItem("fork", fork);
    },
    { key: "fusion.live.v1:31337:" + address(9) + ":" + second, fork: hash(21) },
  );
  await buy.click();
  await expect(approval).toContainText("waiting for confirmation");
  assert.equal(await page.evaluate(() => window.calls), 3);
  await page.evaluate(() => window.confirmApproval());
  await expect(swap).toHaveCount(2);
  await expect(swap.first()).toContainText(hash(2));
  await page.evaluate(() => window.replace());
  await expect(buy).toBeEnabled();
  // Returning to the original fork must still find its own pending operation.
  await page.evaluate(() => sessionStorage.removeItem("fork"));
  await buy.click();
  await expect(page.getByText("Previous Quick Buy transaction is awaiting confirmation: " + hash(4))).toBeVisible();
  assert.equal(await page.evaluate(() => window.calls), 3);
  console.log(
    "Passed refused terms, foreign factory ownership, fork-scoped pending buy and legacy isolation, wallet continuation, duplicate clicks, account cancellation, independent dismissal and fee replacement.",
  );
} finally {
  await browser.close();
}

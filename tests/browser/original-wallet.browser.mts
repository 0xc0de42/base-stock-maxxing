import { activityKey } from "../../frontend/src/fusion/live/activity.ts";
import { journalScope } from "../../frontend/src/fusion/live/journal.ts";
import { asAddress } from "../../frontend/src/fusion/live/units.ts";
import { installAssetLoadFixture } from "../helpers/asset-load-fixture.mts";
import { emptyCatalogSnapshot } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import type { WalletListener } from "../helpers/browser-globals.js";
import { arrayValue } from "../helpers/assert-values.cts";
import { emptyCatalogPage } from "../fork/cases/catalog-fixture.cts";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import {
  BigNumberish,
  FunctionFragment,
  Interface,
  JsonRpcProvider,
  Numeric,
  formatUnits,
} from "ethers";

const origin = new URL(process.env.FRONTEND_URL || "http://127.0.0.1:3000");
assert(["127.0.0.1", "localhost"].includes(origin.hostname));
const { configured, manifest, localWalletRpc } = await (
  await fetch(new URL("/api/config", origin), {
    signal: AbortSignal.timeout(15000),
  })
).json();
assert(configured && manifest.chainId === 31337);
assert(["127.0.0.1", "localhost"].includes(new URL(localWalletRpc).hostname));
async function read(method: string, params: unknown[] = []) {
  const result = await (
    await fetch(localWalletRpc, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    })
  ).json();
  assert(!result.error, result.error?.message);
  return result.result;
}
assert.equal(await read("eth_chainId"), "0x7a69");
const accounts: string[] = (await read("eth_accounts")).slice(0, 2);
assert.equal(accounts.length, 2);
const browser = await chromium.launch({ headless: true });
try {
  const page = await browserPage(browser.newPage());
  const errors: unknown = [];
  page.on("pageerror", (e) => arrayValue(errors).push(e.message));
  // Catalog availability is independent of the wallet and fork in this test.
  await page.route("**/api/assets?*", emptyCatalogPage);
  await page.route("**/api/v1/assets?*", emptyCatalogSnapshot);
  await installAssetLoadFixture(page, origin.href, []);
  await page.addInitScript((accounts) => {
    let account = sessionStorage.getItem("testAccount"),
      chain = sessionStorage.getItem("testChain") || "0x1",
      added = false;
    const listeners: Record<string, Set<WalletListener>> = {};
    const emit = (name: string, arg: string | (string | null)[]) =>
      listeners[name]?.forEach((fn) => fn(arg));
    window.selectAccount = (i: number) => {
      account = accounts[i];
      sessionStorage.setItem("testAccount", account!);
      emit("accountsChanged", [account]);
    };
    window.disconnectTestWallet = () => {
      account = null;
      sessionStorage.removeItem("testAccount");
      emit("accountsChanged", []);
    };
    window.selectChain = (id: string) => {
      chain = id;
      sessionStorage.setItem("testChain", chain);
      emit("chainChanged", chain);
    };
    window.walletMethods = [];
    window.ethereum = {
      on(name, fn) {
        (listeners[name] ??= new Set()).add(fn);
      },
      removeListener(name, fn) {
        listeners[name]?.delete(fn);
      },
      async request({ method, params }) {
        window.walletMethods.push(method);
        if (method === "eth_accounts") return account ? [account] : [];
        if (method === "eth_requestAccounts") {
          account = accounts[0];
          sessionStorage.setItem("testAccount", account!);
          return [account];
        }
        if (method === "eth_chainId") return chain;
        if (
          method === "wallet_addEthereumChain" &&
          params[0].chainId === "0x7a69"
        ) {
          added = true;
          return null;
        }
        if (method === "wallet_switchEthereumChain") {
          if (!added)
            throw Object.assign(new Error("Unknown chain"), { code: 4902 });
          window.selectChain(params[0].chainId);
          return null;
        }
        throw Error("Unexpected wallet method " + method);
      },
    };
  }, accounts);
  const firstHash = "0x" + "ab".repeat(32);
  const provider = new JsonRpcProvider(localWalletRpc);
  const key = activityKey(await journalScope({ manifest, provider }, asAddress(accounts[0])));
  provider.destroy();
  await page.addInitScript(
    ({ key, hash }) => {
      if (sessionStorage.getItem("historySeeded")) return;
      sessionStorage.setItem("historySeeded", "true");
      localStorage.setItem(
        key,
        JSON.stringify({
          transactions: [{ hash, kind: "create", status: "confirmed", at: 1 }],
        }),
      );
    },
    {
      key, hash: firstHash,
    },
  );
  await page.goto(origin.href);
  const block = page.locator("[data-live-block]");
  await block.waitFor({ timeout: 60000 });
  await page
    .getByRole("button", { name: "Connect wallet", exact: true })
    .first()
    .click();
  await page
    .getByRole("button", { name: "Markets", exact: true })
    .first()
    .click();
  await page
    .getByRole("button", { name: /My holdings/i })
    .first()
    .click();
  await page
    .getByRole("button", { name: "Switch network", exact: true })
    .first()
    .click();
  async function checkWallet(i: number) {
    await page
      .getByRole("button", { name: "Markets", exact: true })
      .first()
      .click();
    await page
      .getByRole("button", { name: /My holdings/i })
      .first()
      .click();
    if (i === 0) await page.getByText(firstHash, { exact: false }).waitFor();
    else {
      await page
        .getByText("No transactions recorded for this wallet.")
        .waitFor();
      await expect(page.getByText(firstHash, { exact: false })).toHaveCount(0);
    }
    const tag =
      "0x" + Number(await block.getAttribute("data-live-block")).toString(16);
    const erc20 = new Interface([
      "function balanceOf(address) view returns(uint256)",
      "function decimals() view returns(uint8)",
      "function symbol() view returns(string)",
    ]);
    async function call(name: string | FunctionFragment, args: unknown[] = []) {
      const data = erc20.encodeFunctionData(name, args);
      return erc20.decodeFunctionResult(
        name,
        await read("eth_call", [{ to: manifest.settlementToken, data }, tag]),
      )[0];
    }
    const raw = await call("balanceOf", [accounts[i]]);
    const decimal = (
      value: BigNumberish,
      scale: string | Numeric | undefined,
    ) => formatUnits(value, scale).replace(/\.0$/, "");
    await expect(
      page.getByText(
        decimal(raw, await call("decimals")) + " " + (await call("symbol")),
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      page.getByText(
        decimal(BigInt(await read("eth_getBalance", [accounts[i], tag])), 18) +
          " ETH",
        { exact: true },
      ),
    ).toBeVisible();
  }
  async function openDraft() {
    await page
      .getByRole("button", { name: "Launch a market", exact: true })
      .first()
      .click();
    return page.locator("#fusion-create-name");
  }
  await checkWallet(0);
  await (await openDraft()).fill("Account A draft");
  // Restore a submitted hash for a transaction already mined by the local deployer.
  const deployed = await read("eth_getBlockByNumber", [
    "0x" + manifest.deploymentBlock.toString(16),
    true,
  ]);
  const submitted = deployed.transactions.find(
    (tx: { from: string }) =>
      tx.from.toLowerCase() === accounts[0].toLowerCase(),
  );
  assert(submitted, "expected a local deployer transaction at deploymentBlock");
  const receipt = await read("eth_getTransactionReceipt", [submitted.hash]);
  assert.equal(receipt.status, "0x1");
  await page.evaluate(
    ({ factory, account, hash }) => {
      const key = `fusion.live.v1:31337:${factory.toLowerCase()}:${account.toLowerCase()}`;
      const saved = JSON.parse(localStorage.getItem(key) ?? '{"transactions":[]}');
      saved.transactions.push({
        hash,
        kind: "local deployment",
        status: "pending",
        at: Date.now(),
      });
      localStorage.setItem(key, JSON.stringify(saved));
    },
    {
      factory: manifest.contracts.factory,
      account: accounts[0],
      hash: submitted.hash,
    },
  );
  const beforeReload = await page.evaluate(() => window.walletMethods);
  await page.reload();
  await expect(page.locator("#fusion-create-name")).toHaveValue("Account A draft");
  assert.equal(new URL(page.url()).pathname, "/launch");
  await checkWallet(0);
  await expect(
    page.getByText(`local deployment · ${submitted.hash} · confirmed`, {
      exact: true,
    }),
  ).toBeVisible();
  await expect(await openDraft()).toHaveValue("Account A draft");
  await page.evaluate(() => window.selectAccount(1));
  await expect(page.locator("#fusion-create-name")).toHaveValue("");
  assert.equal(new URL(page.url()).pathname, "/launch");
  await checkWallet(1);
  await expect(await openDraft()).toHaveValue("");
  await page.evaluate(() => window.selectAccount(0));
  await expect(await openDraft()).toHaveValue("Account A draft");
  await page.evaluate(() => window.selectChain("0x1"));
  await expect(await openDraft()).toHaveValue("");
  await page
    .getByRole("button", { name: "Markets", exact: true })
    .first()
    .click();
  await page
    .getByRole("button", { name: /My holdings/i })
    .first()
    .click();
  await page
    .getByRole("button", { name: "Switch network", exact: true })
    .first()
    .click();
  await expect(await openDraft()).toHaveValue("Account A draft");
  await page.evaluate(() => window.disconnectTestWallet());
  await expect(await openDraft()).toHaveValue("");
  assert.deepEqual(errors, []);
  const methods = [
    ...beforeReload,
    ...(await page.evaluate(() => window.walletMethods)),
  ];
  assert(methods.includes("wallet_addEthereumChain"));
  assert(
    methods.every((m) =>
      [
        "eth_accounts",
        "eth_requestAccounts",
        "eth_chainId",
        "wallet_switchEthereumChain",
        "wallet_addEthereumChain",
      ].includes(m),
    ),
  );
  await page.route("**/api/config", (route) =>
    route.fulfill({
      json: { configured: false, message: "Missing local deployment" },
    }),
  );
  await page.reload();
  await expect(page.locator("main").getByRole("alert")).toHaveText(
    "Missing local deployment",
  );
  await expect(
    page.getByRole("button", { name: "Connect demo wallet" }),
  ).toHaveCount(0);
  console.log(
    "PASS original app: local network addition/switch, block-pinned ETH and settlement balances, receipt reconciliation and draft restoration after reload, draft isolation across accounts, networks and disconnect; no signing requests.",
  );
} finally {
  await browser.close();
}

import { emptyCatalogSnapshot } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import type { WalletListener } from "../helpers/browser-globals.js";
import { arrayValue } from "../helpers/assert-values.cts";
import { emptyCatalogPage } from "../fork/cases/catalog-fixture.cts";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { getAddress } from "ethers";

const origin = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:3176");
assert.equal(origin.hostname, "127.0.0.1");
const { localWalletRpc, manifest } = await (
  await fetch(new URL("/api/config", origin))
).json();
assert.equal(manifest.chainId, 31337);
assert.equal(new URL(localWalletRpc).hostname, "127.0.0.1");
const rpc = async (method: string, params: never[]) => {
  const json = await (
    await fetch(localWalletRpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    })
  ).json();
  assert(!json.error, json.error?.message);
  return json.result;
};
const accounts = (await rpc("eth_accounts", [])).slice(0, 2).map(getAddress);
const browser = await chromium.launch();
try {
  const page = await browserPage(browser.newPage());
  const errors: unknown = [];
  page.on("pageerror", (e) => arrayValue(errors).push(e.message));
  await page.addInitScript((accounts) => {
    const listeners = new Set<WalletListener>();
    let authorized = JSON.parse(
      sessionStorage.getItem("test.authorized") ?? "null",
    ) ?? [accounts[0]];
    window.revokeSecond = () => {
      authorized = [accounts[0]];
      for (const cb of listeners) cb(authorized);
    };
    window.ethereum = {
      on(name: string, fn: WalletListener) {
        if (name === "accountsChanged") listeners.add(fn);
      },
      removeListener(name: string, fn: WalletListener) {
        if (name === "accountsChanged") listeners.delete(fn);
      },
      async request({ method, params }) {
        if (method === "eth_accounts") return authorized;
        if (method === "eth_chainId") return "0x7a69";
        if (method === "wallet_requestPermissions") {
          if (JSON.stringify(params) !== '[{"eth_accounts":{}}]')
            throw Error("Unexpected permissions");
          if (authorized.length > 1)
            throw Object.assign(Error("Cancelled"), { code: 4001 });
          authorized = accounts;
          sessionStorage.setItem("test.authorized", JSON.stringify(accounts));
          return [{ parentCapability: "eth_accounts" }];
        }
        throw Error("Unexpected wallet method " + method);
      },
    };
    localStorage.setItem(
      "fusion.favs." + accounts[1].toLowerCase(),
      "0x0000000000000000000000000000000000000011",
    );
  }, accounts);
  await page.route("**/api/assets?*", emptyCatalogPage);
  await page.route("**/api/v1/assets?*", emptyCatalogSnapshot);
  await page.goto(origin.href);
  const markets = page.locator("#markets");
  const holdings = markets.getByRole("button", { name: /^My holdings/i });
  const favorites = markets.getByRole("button", { name: /^Favorites/i });
  const choose = markets.getByRole("combobox", { name: "Active account" });
  const switchButton = markets.getByRole("button", { name: "Switch account" });
  await holdings.click({ timeout: 60000 });
  await switchButton.click();
  await expect(choose).toHaveValue(accounts[0]);
  await choose.selectOption(accounts[1]);
  await expect(holdings).toHaveAttribute("aria-pressed", "true");
  await expect(choose).toHaveValue(accounts[1]);
  await favorites.click();
  await expect(favorites).toContainText("1");
  await switchButton.click(); // Cancel in the wallet.
  await expect(choose).toHaveValue(accounts[1]);
  await page.reload();
  await favorites.click();
  await expect(choose).toHaveValue(accounts[1]);
  await choose.selectOption(accounts[0]);
  await expect(favorites).toHaveAttribute("aria-pressed", "true");
  await expect(favorites).not.toContainText("1");
  await choose.selectOption(accounts[1]);
  await page.evaluate(() => window.revokeSecond());
  await expect(choose).toHaveCount(0);
  await expect(markets.getByTitle(accounts[0], { exact: true })).toBeVisible();
  assert.deepEqual(errors, []);
  console.log(
    "PASS holdings and favorites account switching, cancelled permissions, reload and revocation.",
  );
} finally {
  await browser.close();
}

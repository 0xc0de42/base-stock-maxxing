/** Live catalog and RPC, no wallet or writes. Check the routes shown to a creator. */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { ax1, legacyMarkets, stockRegistry } from "../../scripts/contracts/vault-base-markets.cts";
import { originalStocks } from "../../scripts/demo/original-stocks.js";
import { asAddress } from "../../frontend/src/fusion/live/units.js";
import { browserPage } from "../helpers/browser-runtime.cts";

const origin = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:13000");
assert.equal(origin.href, `http://127.0.0.1:${origin.port}/`);
const directory = process.env.EVIDENCE_DIR ?? "test-results/clanker-vault/base-markets/picker";
await mkdir(directory, { recursive: true });
const stocks = originalStocks;
const tokens = [{ symbol: "AX1", address: ax1 },
  { symbol: "MILF", address: "0x2d4bCC58fd1B101ae71c4B15C02178e1fBe777dF" },
  { symbol: "Conway", address: "0x86Cdd90bc48f7b5a866fEaAF5023B8802Dc2Ab07" },
  { symbol: "noice", address: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69" },
  ...legacyMarkets(asAddress(stockRegistry.usdc)).map(({ label, asset }) => ({ symbol: label, address: asset }))];
const browser = await chromium.launch();
try {
  for (const [tab, assets] of [["Stocks", stocks.slice(0, 5)], ["Stocks", stocks.slice(5)], ["Clanker", tokens]] as const) {
    const mobile = assets.length === 5;
    const page = await browserPage(browser.newPage({ reducedMotion: "reduce", isMobile: mobile, hasTouch: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 980 } }));
    const routes = page.getByLabel("Selected asset funding routes");
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.goto(new URL("/launch", origin).href);
      await page.locator("[data-live-block]").waitFor();
      await page.locator("#fusion-create-name").fill("Base Markets");
      await page.locator("#fusion-create-symbol").fill("BSTM");
      await page.getByRole("button", { name: "02 Basket", exact: true }).click();
      const picker = page.locator("#launch-assets");
      await picker.getByRole("button", { name: tab, exact: true }).click();
      for (const { symbol, address } of assets) {
        await picker.locator("input").first().fill(symbol);
        await picker.locator(`[data-row-key="${address}" i]`).click();
      }
      await expect(routes.getByRole("listitem").filter({ hasText: ": Ready" }))
        .toHaveCount(assets.length, { timeout: 45_000 });
      await expect(page.locator("#fusion-create-budget, #fusion-create-slippage")).toHaveCount(0);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      await routes.screenshot({ path: `${directory}/${tab}-${assets.length}.png` });
      console.log(await routes.innerText());
      assert.deepEqual(errors, []);
    } catch (error) {
      console.error((await page.locator("body").innerText()).slice(-1900));
      throw error;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}

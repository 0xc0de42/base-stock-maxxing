import { emptyCatalogSnapshot } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { arrayValue } from "../helpers/assert-values.cts";
import assert from "node:assert/strict";
import { chromium, firefox } from "@playwright/test";
const origin = process.env.FRONTEND_URL ?? "http://127.0.0.1:3001";
const engine = process.env.BROWSER === "firefox" ? firefox : chromium;
const browser = await engine.launch({ headless: true });
try {
  for (const viewport of [
    { width: 1440, height: 1000 },
    { width: 390, height: 844 },
  ]) {
    const page = await browserPage(browser.newPage({ viewport }));
    page.setDefaultTimeout(60000);
    const errors: unknown = [];
    page.on("pageerror", (error) => arrayValue(errors).push(error.message));
    page.on("console", (message) => {
      if (
        ["error", "warning"].includes(message.type()) &&
        /hydrat|server rendered HTML|didn.t match/i.test(message.text())
      )
        arrayValue(errors).push(message.text());
    });
    await page.route("**/api/v1/assets?*", emptyCatalogSnapshot);
    await page.goto(origin);
    await page.getByRole("heading", { name: /Community markets/ }).waitFor();
    await page.locator("[data-live-block]").waitFor();
    await page
      .getByRole("button", {
        name: viewport.width < 768 ? "Wallet" : "Connect wallet",
        exact: true,
      })
      .first()
      .waitFor();
    const launch = page.getByRole("button", {
      name: "Launch a market",
      exact: true,
    });
    for (const button of await launch.all())
      if (await button.isVisible()) {
        await button.click();
        break;
      }
    await page.getByRole("heading", { name: /Launch a market/ }).waitFor();
    assert.deepEqual(errors, []);
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
      "Page should fit the viewport",
    );
    await page.close();
  }
  console.log(
    "PASS: desktop/mobile live markets, wallet prompt, launch navigation and viewport layout",
  );
} finally {
  await browser.close();
}

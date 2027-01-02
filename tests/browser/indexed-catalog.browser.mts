import { baseFork } from "../../packages/fusion-read/src/baseFork.js";
/** Read-only check against the indexed Base demo with a partial backfill. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { browserPage } from "../helpers/browser-runtime.cts";

const fork = baseFork();
const origin = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:13000");
assert.equal(origin.href, `http://127.0.0.1:${origin.port}/`);
const directory = process.env.EVIDENCE_DIR ?? "test-results/asset-catalog";
await mkdir(directory, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
  const page = await browserPage(browser.newPage({ viewport: { width: 1440, height: 980 }, reducedMotion: "reduce" }));
  const errors: string[] = [];
  page.on("request", request => {
    if (/bankr/i.test(new URL(request.url()).hostname)) errors.push("Retired provider request");
  });
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(new URL("/launch", origin).href, { waitUntil: "domcontentloaded" });
  await page.locator("[data-live-block]").waitFor();
  await expect(page.getByRole("button", { name: "Import V4 draft JSON" })).toHaveCount(0);
  await expect(page.getByLabel("Published image URL")).toHaveCount(0);
  await page.locator("#fusion-create-name").fill("Catalog check");
  await page.locator("#fusion-create-symbol").fill("CTLG");
  await page.getByRole("button", { name: "02 Basket", exact: true }).click();
  const picker = page.locator("#launch-assets");
  const table = picker.getByLabel("Asset candidates");
  const rows = table.locator("[data-row-key]");
  const capture = (name: string) => picker.screenshot({ path: `${directory}/indexed-${name}.png`, animations: "disabled" });
  const tabs = {
    Stocks: ["Stock token"],
    Fusion: ["Fusion portfolio"],
    // Newest is ordered across sources. Stocks without a timestamp can be many pages later.
    All: [],
    Trending: ["Token · Clanker"],
    Clanker: ["Token · Clanker"],
  };
  for (const [name, labels] of Object.entries(tabs)) {
    const tab = picker.getByRole("button", { name, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-pressed", "true");
    const order = picker.locator('button[aria-haspopup="dialog"]').filter({ hasText: /Newest|Name A–Z|Clanker \+ cStocks/ });
    await expect(order).toHaveText(name === "Trending" ? "Clanker + cStocks" : name === "Stocks" ? "Name A–Z" : "Newest");
    await expect(rows.first()).toBeVisible({ timeout: 30_000 });
    if (name === "Trending") await expect(order).toBeDisabled();
    if (name === "Stocks") {
      await order.click();
      const menu = picker.getByRole("dialog", { name: "Order" });
      await expect(menu.getByText("Discovery order")).toHaveCount(0);
      await menu.getByRole("button", { name: "Newest" }).click();
      await expect(order).toHaveText("Newest");
    }
    for (const label of labels) await expect(table.locator("tbody")).toContainText(label, { timeout: 30_000 });
    await capture(name);
    if (name === "Trending") {
      // Up to 100 ranked launches can precede the mixed catalog tail.
      for (let rank = 1; rank <= 106 && !(await table.locator("tbody").getByText(/Stock token/).count()); rank += 5) {
        await rows.locator("td:first-child").filter({ hasText: new RegExp(`^${rank}$`) }).scrollIntoViewIfNeeded();
      }
      await expect(table.locator("tbody")).toContainText("Stock token");
    }
  }

  // The table virtualizes rows. Collect each rank across overlapping viewports.
  const addresses = new Map<number, string>();
  for (let rank = 1; rank <= 151; rank += 5) {
    const cell = rows.locator("td:first-child").filter({ hasText: new RegExp(`^${rank}$`) });
    await cell.scrollIntoViewIfNeeded({ timeout: 20_000 });
    const visible = await rows.evaluateAll(elements => elements.map(element => ({
      rank: Number(element.firstElementChild?.textContent), address: element.getAttribute("data-row-key"),
    })));
    for (const row of visible) {
      assert.ok(row.address && /^0x[\da-f]{40}$/i.test(row.address));
      const address = row.address.toLowerCase();
      if (addresses.has(row.rank)) assert.equal(addresses.get(row.rank), address);
      addresses.set(row.rank, address);
    }
  }
  const first151 = Array.from({ length: 151 }, (_, index) => addresses.get(index + 1));
  assert.ok(first151.every(Boolean));
  assert.equal(new Set(first151).size, 151);
  await capture("scroll");
  await writeFile(`${directory}/indexed-scroll.json`, JSON.stringify({ first151 }, null, 2));

  // Only expect an absent contract for launches after this run’s Base pin.
  const search = picker.getByLabel("Search assets");
  for (const [block, address] of [
    [69_424_947, "0xb69f7d1e146d20dbd38a4503d35bd1b89270cccc"],
    [30_530_166, "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69"],
  ] as const) {
    await search.fill(address);
    await expect(rows).toHaveCount(1, { timeout: 30_000 });
    await expect(rows).toHaveAttribute("data-row-key", new RegExp(`^${address}$`, "i"), { timeout: 30_000 });
    await expect(rows).toContainText("noice");
    await capture(`noice-${block}`);
    if (block > fork.blockNumber) {
      await rows.click();
      const routes = page.getByLabel("Selected asset funding routes");
      await expect(routes).toContainText(/Unavailable on this fork snapshot|unavailable at the local Base fork/i,
        { timeout: 30_000 });
      await routes.screenshot({ path: `${directory}/indexed-after-fork.png` });
      await rows.click();
    }
  }
  assert.deepEqual(errors, []);
  console.log("Verified five tabs, 151 distinct Clanker rows and both noice address searches.");
} finally {
  await browser.close();
}

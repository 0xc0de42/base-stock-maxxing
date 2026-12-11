import { installAssetLoadFixture } from "../helpers/asset-load-fixture.mts";
import { catalogQuery, catalogToken, fulfillCatalog } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { arrayValue } from "../helpers/assert-values.cts";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

// Read-only fork proof: metadata is fixture data; eligibility uses the app's real RPC.
const origin = new URL(process.env.FRONTEND_URL || "http://127.0.0.1:3276");
assert(["localhost", "127.0.0.1"].includes(origin.hostname));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browserPage(
    browser.newPage({
      viewport: { width: 1100, height: 900 },
    }),
  );
  const errors: unknown = [];
  page.on("pageerror", (error) => arrayValue(errors).push(error.message));
  await installAssetLoadFixture(page, origin.href, [
    catalogToken({ token: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69", symbol: "NOICE", name: "NOICE" }),
    catalogToken({ token: "0x0000000000000000000000000000000000000091", symbol: "UNAVAILABLE", name: "Unavailable fixture" }),
  ]);
  await page.route("**/api/v1/assets?*", route => {
    const query = catalogQuery(route.request().url());
    return fulfillCatalog(route, query.sources.includes("clanker") ? [
      catalogToken({ token: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69", symbol: "NOICE", name: "NOICE" }),
      catalogToken({ token: "0x0000000000000000000000000000000000000091", symbol: "UNAVAILABLE", name: "Unavailable fixture" }),
    ].filter(row => `${row.identity.address} ${row.name} ${row.symbol}`.toLowerCase().includes(query.search.toLowerCase())) : []);
  });
  await page.route("**/api/assets?*", (route) => {
    const source = new URL(route.request().url()).searchParams.get("source");
    const assets =
      source === "clanker"
        ? [
            {
              address: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69",
              symbol: "NOICE",
              name: "NOICE",
            },
            {
              address: "0x0000000000000000000000000000000000000091",
              symbol: "UNAVAILABLE",
              name: "Unavailable fixture",
            },
          ].map((asset) => ({
            ...asset,
            chainId: 8453,
            group: "base",
            sources: [source],
          }))
        : [];
    return route.fulfill({
      json: {
        source,
        chainId: 8453,
        assets,
        nextCursor: null,
        incomplete: false,
        observedAt: Date.now(),
      },
    });
  });
  await page.goto(origin.href);
  await page.locator("[data-live-block]").waitFor({ timeout: 60000 });
  await page
    .getByRole("button", { name: "Launch a market", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "02 Vault", exact: true }).click();
  const picker = page.locator("#launch-assets");
  const search = picker.locator("input").first();
  await search.fill("NOICE");
  await picker.getByRole("row").filter({ hasText: "NOICE" }).click();
  const status = page.getByRole("list", {
    name: "Selected asset funding routes",
  });
  await expect(status).toContainText("USDC → WETH → asset · V3", {
    timeout: 120000,
  });
  await expect(page.getByRole("button", { name: /^03 / })).toBeEnabled();
  await search.fill("UNAVAILABLE");
  await picker.getByRole("row").filter({ hasText: "UNAVAILABLE" }).click();
  await expect(status).toContainText("Unavailable on this fork snapshot", {
    timeout: 60000,
  });
  await expect(page.getByRole("button", { name: /^03 / })).toBeDisabled();
  await expect(page.getByRole("button", { name: /^04 / })).toBeDisabled();
  await search.fill("UNAVAILABLE");
  await picker.getByRole("row").filter({ hasText: "UNAVAILABLE" }).click();
  await expect(page.getByRole("button", { name: /^03 / })).toBeEnabled({
    timeout: 60000,
  });
  await page.screenshot({
    path: process.env.ROUTING_SCREENSHOT || "/tmp/fusion-routing-picker.png",
    fullPage: true,
  });
  if (process.env.ROUTING_MOBILE_SCREENSHOT) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: process.env.ROUTING_MOBILE_SCREENSHOT, fullPage: true });
  }
  assert.deepEqual(errors, []);
  console.log(
    "PASS: NOICE USDC/WETH V3 route, unavailable token blocks progress, removal restores progress; no wallet transactions.",
  );
} finally {
  await browser.close();
}

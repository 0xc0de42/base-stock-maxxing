import { browserPage } from "../helpers/browser-runtime.cts";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
const browser = await chromium.launch({ headless: true });
try {
  const page = await browserPage(
    browser.newPage({
      viewport: { width: 1440, height: 1000 },
    }),
  );
  const requests: { trending: boolean; offset: number; limit: number }[] = [];
  const { promise: trendingGate, resolve: releaseTrending } =
    Promise.withResolvers<void>();
  let failTrending = true;
  await page.route("**/api/assets?*", async (route) => {
    const url = new URL(route.request().url());
    const trending = url.searchParams.get("sortBy") === "trending";
    const offset = Number(url.searchParams.get("cursor") || 0),
      limit = Number(url.searchParams.get("limit") || 20);
    const total = trending ? 150 : 350;
    const end = Math.min(offset + limit, total);
    requests.push({ trending, offset, limit });
    if (trending && offset === 140) {
      await trendingGate;
      if (failTrending) return route.fulfill({ status: 503, json: {} });
    }
    await route.fulfill({
      json: {
        assets: Array.from({ length: end - offset }, (_, i) => ({
          token: `0x${(offset + i + (trending ? 1000 : 1)).toString(16).padStart(40, "0")}`,
          symbol: `${trending ? "TREND" : "RECENT"}${offset + i}`,
          name: "Buffer test",
        })),
        nextCursor: end < total ? String(end) : null,
      },
    });
  });
  await page.goto(process.env.FRONTEND_URL ?? "http://localhost:3000");
  await expect
    .poll(() =>
      requests.filter((r) => !r.trending).reduce((sum, r) => sum + r.limit, 0),
    )
    .toBe(150);
  await expect(page.getByRole("status")).toHaveText(
    "Loading deployment and token lists…",
  );
  await expect(
    page.getByRole("button", { name: "Launch a market", exact: true }),
  ).toHaveCount(0);
  releaseTrending();
  await expect(
    page.getByRole("alert").filter({ hasText: "could not be loaded" }),
  ).toBeVisible();
  failTrending = false;
  await page.getByRole("button", { name: "Retry loading" }).click();
  const home = page.locator("#markets");
  await expect(home.getByText("TREND0", { exact: true })).toBeVisible();
  assert.equal(
    await home.locator("table").count(),
    0,
    "Original H0 list layout is retained",
  );
  await expect(
    home.getByRole("button", { name: "Buy TREND0 · 10", exact: true }).first(),
  ).toBeEnabled();
  assert.deepEqual(
    requests.filter((r) => r.trending).map((r) => r.offset),
    [0, 20, 40, 60, 80, 100, 120, 140, 140],
    "Startup resumes the failed trending page",
  );
  await page
    .getByRole("button", { name: "Launch a market", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "02 Vault", exact: true }).click();
  await expect(page.locator("tbody tr")).toHaveCount(150);
  await page.getByRole("button", { name: "Clanckr", exact: true }).click();
  await expect(page.locator("tbody tr")).toHaveCount(150);
  assert.equal(
    requests.filter((r) => !r.trending).reduce((sum, r) => sum + r.limit, 0),
    150,
    "Startup retry, All and Clanckr reuse the recent preload",
  );
  const first = page.locator("tbody tr").filter({ hasText: "RECENT0" });
  await first.click();
  await page.locator("tbody tr").nth(50).scrollIntoViewIfNeeded();
  await expect(page.locator("tbody tr")).toHaveCount(200);
  await page.locator("tbody tr").nth(100).scrollIntoViewIfNeeded();
  await expect(page.locator("tbody tr")).toHaveCount(250);
  assert.deepEqual(
    requests.filter((r) => !r.trending).map((r) => r.offset + r.limit),
    [20, 40, 60, 80, 100, 120, 140, 150, 170, 190, 200, 220, 240, 250],
  );
  await page.getByRole("button", { name: "Trending", exact: true }).click();
  await expect(page.locator("tbody tr")).toHaveCount(150);
  await expect(
    page.getByText(
      "All 150 matching trending tokens loaded. Clanker has no next page.",
    ),
  ).toBeVisible();
  await page
    .getByRole("button", { name: /Selected/ })
    .first()
    .click();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  assert.equal(await first.getAttribute("aria-selected"), "true");
  assert(
    requests.every((r) => r.limit <= 20),
    "Upstream API page limit respected",
  );
  console.log(
    "Recent/trending tabs, 150-row preload, 50-row increments, 100-row buffer, and cross-tab selection passed.",
  );
} finally {
  await browser.close();
}

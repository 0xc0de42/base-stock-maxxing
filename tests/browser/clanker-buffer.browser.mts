import { catalogQuery, catalogToken, fulfillCatalog } from "../helpers/catalog-snapshot.mts";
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
  const catalogRequests: number[] = [];
  await page.route("**/api/v1/assets?*", route => {
    const query = catalogQuery(route.request().url());
    const trending = query.sort === "interleaved-discovery";
    const offset = query.cursor.kind === "some" ? Number(query.cursor.value) : 0;
    const total = trending ? 150 : 350;
    const end = Math.min(offset + query.pageSize, total);
    catalogRequests.push(offset);
    return fulfillCatalog(route, Array.from({ length: end - offset }, (_, i) => catalogToken({
      token: `0x${(offset + i + (trending ? 1000 : 1)).toString(16).padStart(40, "0")}`,
      symbol: `${trending ? "TREND" : "RECENT"}${offset + i}`, name: "Buffer test",
    })), end < total ? String(end) : null);
  });
  await page.goto(process.env.FRONTEND_URL ?? "http://localhost:3000");
  await page
    .getByRole("button", { name: "Launch a market", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "02 Vault", exact: true }).click();
  const picker = page.locator("#launch-assets");
  const rows = picker.locator("tbody tr");
  await picker.locator("input").first().fill("Buffer");
  await expect(rows.first()).toContainText("RECENT0");
  await rows.first().click();
  const initial = await rows.count();
  assert(initial > 0 && initial <= 100, "First contract page is bounded");
  await picker.getByRole("button", { name: "Load more assets", exact: true }).click();
  await expect.poll(() => rows.count()).toBeGreaterThan(initial);
  assert(catalogRequests.some(offset => offset > 0), "Picker follows server cursors");
  await picker.getByRole("button", { name: "Trending", exact: true }).click();
  await expect(rows.first()).toContainText("TREND0");
  await picker.getByRole("button", { name: /Selected/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("RECENT0");
  await expect(rows.first()).toHaveAttribute("aria-selected", "true");
  console.log(
    "Contract cursor pagination, trending scope and cross-tab selection passed.",
  );
} finally {
  await browser.close();
}

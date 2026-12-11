import { catalogQuery, catalogToken, fulfillCatalog, unavailableCatalog } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { arrayValue } from "../helpers/assert-values.cts";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const browser = await chromium.launch({ headless: true });
try {
  const page = await browserPage(
    browser.newPage({
      viewport: { width: 1440, height: 1000 },
    }),
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => arrayValue(errors).push(error.message));
  const token = (id: number, symbol: string) => ({
    token: "0x" + id.toString(16).padStart(40, "0"),
    symbol,
    name: symbol,
  });
  const slow = Promise.withResolvers<void>();
  let offline = true,
    repeat = true;
  const snapshotRequests: { q: string; sort: string; cursor: string | null }[] = [];
  await page.route("**/api/v1/assets?*", async route => {
    const query = catalogQuery(route.request().url());
    const cursor = query.cursor.kind === "some" ? query.cursor.value : null;
    snapshotRequests.push({ q: query.search, sort: query.sort, cursor });
    const reply = (assets: ReturnType<typeof token>[], next: string | null = null) =>
      fulfillCatalog(route, assets.map(asset => catalogToken({ ...asset, name: `${query.search} ${asset.name}`.trim() })), next);
    if (query.search === "offline") {
      if (offline) return unavailableCatalog(route);
      return reply([token(25, "RECOVERED")]);
    }
    if (query.search === "cycle") {
      if (!cursor) return reply([token(22, "VALID")], "a");
      if (cursor === "a") return reply([token(22, "VALID")], "b");
      assert.equal(cursor, "b");
      return repeat ? reply([token(23, "INVALID-PAGE")], "a") : reply([token(24, "FINAL")]);
    }
    if (query.search === "slow") { await slow.promise; return reply([token(30, "STALE")]); }
    if (query.search === "latest") return reply([token(31, query.sort === "interleaved-discovery" ? "LATEST-TREND" : "LATEST-RECENT")]);
    if (query.search === "SECOND") return reply([token(21, "SECOND")]);
    return cursor ? reply([token(21, "SECOND")]) : reply([token(1, "FIRST")], "page2");
  });
  await page.goto(process.env.FRONTEND_URL ?? "http://localhost:3000");
  await page
    .getByRole("button", { name: "Launch a market", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "02 Vault", exact: true }).click();
  const picker = page.locator("#launch-assets");
  const rows = picker.locator("tbody tr");
  const tab = (name: string) =>
    picker.getByRole("button", { name, exact: true });
  const search = picker.locator("input").first();
  await search.fill("fixture");
  const first = rows.filter({ hasText: "FIRST" });
  await expect(first).toBeVisible();
  await expect(rows.filter({ hasText: "SECOND" })).toBeVisible();
  await first.click();
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(rows.filter({ hasText: "SECOND" })).toBeVisible();
  await search.fill("SECOND");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("SECOND");
  await search.fill("");
  await picker.getByRole("button", { name: /Selected/ }).click();
  await expect(first).toHaveAttribute("aria-selected", "true");

  await tab("Clanker").click();
  await search.fill("cycle");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("VALID");
  await expect.poll(() => snapshotRequests.filter(request => request.q === "cycle").length).toBe(3);
  await expect(picker.getByRole("alert")).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("VALID");
  await expect(rows.filter({ hasText: "INVALID-PAGE" })).toHaveCount(0);
  repeat = false;
  await picker.getByRole("button", { name: /Retry/ }).click();
  await expect(picker.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => snapshotRequests.filter(request => request.q === "cycle").length).toBe(6);
  await expect(rows).toHaveCount(2);
  await expect(rows.last()).toContainText("FINAL");

  await search.fill("slow");
  await expect.poll(() => snapshotRequests.some((r) => r.q === "slow")).toBe(true);
  await search.fill("latest");
  await tab("Trending").click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("LATEST-TREND");
  slow.resolve();
  await tab("Clanker").click();
  await expect(rows).toContainText("LATEST-RECENT");
  await tab("Trending").click();
  await expect(rows).toContainText("LATEST-TREND");
  await expect(rows.filter({ hasText: "STALE" })).toHaveCount(0);
  assert(snapshotRequests.some(request => request.cursor === "page2"), "Server cursor followed");

  await search.fill("offline");
  const offlineAlert = picker
    .getByRole("alert")
    .filter({ has: page.getByRole("button", { name: "Retry", exact: true }) });
  await expect(offlineAlert).toBeVisible();
  offline = false;
  await offlineAlert.getByRole("button", { name: /Retry/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("RECOVERED");
  assert.deepEqual(errors, []);
  console.log(
    "Contract picker selection/pagination, stale response rejection, scope changes and HTTP retry passed.",
  );
} finally {
  await browser.close();
}

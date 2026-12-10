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
  const requests: {
    q: string | null;
    feed: string | null;
    cursor: string | null;
  }[] = [];
  page.on("pageerror", (error) => arrayValue(errors).push(error.message));
  const token = (id: number, symbol: string) => ({
    token: "0x" + id.toString(16).padStart(40, "0"),
    symbol,
    name: symbol,
  });
  const legacy = ["v0", "v1", "v2", "v3", "v3.1"].map((version, i) => ({
    ...token(50 + i, "LEGACY-" + version),
    version,
  }));
  const slow = Promise.withResolvers<void>();
  let offline = true,
    repeat = true;
  await page.route("**/api/assets?*", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const q = params.get("q"),
      feed = params.get("sortBy"),
      cursor = params.get("cursor");
    requests.push({ q, feed, cursor });
    const reply = (
      assets: {
        token: string;
        symbol: string;
        name: string;
        version?: string;
      }[],
      nextCursor: string | null = null,
    ) => route.fulfill({ json: { assets, nextCursor, incomplete: false } });
    if (q === "offline") {
      if (offline) return route.fulfill({ status: 502, json: {} });
      return reply([token(25, "RECOVERED")]);
    }
    if (q === "cycle") {
      if (!cursor) return reply([token(22, "VALID")], "a");
      if (cursor === "a") return reply([token(22, "VALID")], "b"); // duplicate-only page
      assert.equal(cursor, "b");
      return repeat
        ? reply([token(23, "INVALID-PAGE")], "a")
        : reply([token(24, "FINAL")]);
    }
    if (q === "slow") {
      await slow.promise;
      return reply([token(30, "STALE")], "another");
    }
    if (q === "latest")
      return reply([
        feed === "trending"
          ? token(31, "LATEST-TREND")
          : token(32, "LATEST-RECENT"),
      ]);
    return cursor || q
      ? reply([{ ...token(21, "SECOND"), version: "v5" }])
      : reply([{ ...token(1, "FIRST"), version: "v4" }, ...legacy], "page2");
  });
  await page.goto(process.env.FRONTEND_URL ?? "http://localhost:3000");
  for (const version of ["V0", "V1", "V2", "V3", "V3.1", "V4", "V5"]) {
    await expect(
      page
        .locator("#markets")
        .getByTitle(`Clanker ${version}`, { exact: true }),
    ).toHaveText(version);
  }
  await page
    .getByRole("button", { name: "Launch a market", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "02 Vault", exact: true }).click();
  const picker = page.locator("#launch-assets");
  const rows = picker.locator("tbody tr");
  const tab = (name: string) =>
    picker.getByRole("button", { name, exact: true });
  const first = rows.filter({ hasText: "FIRST" });
  await expect(first.getByTitle("Clanker V4", { exact: true })).toContainText(
    "V4",
  );
  await expect(
    rows
      .filter({ hasText: "SECOND" })
      .getByTitle("Clanker V5", { exact: true }),
  ).toContainText("V5");
  for (const asset of legacy) {
    await expect(
      rows.getByTitle(`Clanker ${asset.version.toUpperCase()}`, {
        exact: true,
      }),
    ).toBeVisible();
  }
  await first.click();
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(rows.filter({ hasText: "SECOND" })).toBeVisible();
  const search = picker.locator("input").first();
  await search.fill("SECOND");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("SECOND");
  await picker.getByRole("button", { name: /Selected/ }).click();
  await expect(first).toHaveAttribute("aria-selected", "true");

  await tab("Clanckr").click();
  await search.fill("cycle");
  const cycleAlert = picker
    .getByRole("alert")
    .filter({ hasText: "repeated a pagination cursor" });
  await expect(cycleAlert).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("VALID");
  repeat = false;
  await cycleAlert.getByRole("button", { name: "Retry" }).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.last()).toContainText("FINAL");
  assert.deepEqual(
    requests.filter((r) => r.q === "cycle").map((r) => r.cursor),
    [null, "a", "b", "b"],
  );

  await search.fill("slow");
  await expect.poll(() => requests.some((r) => r.q === "slow")).toBe(true);
  await search.fill("latest");
  await tab("Trending").click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("LATEST-TREND");
  const slowDone = page.waitForEvent(
    "requestfinished",
    (req) => new URL(req.url()).searchParams.get("q") === "slow",
  );
  slow.resolve();
  await slowDone;
  await tab("Clanckr").click();
  await expect(rows).toContainText("LATEST-RECENT");
  await tab("Trending").click();
  await expect(rows).toContainText("LATEST-TREND");
  assert.equal(
    requests.filter((r) => r.q === "latest" && r.feed === "trending").length,
    1,
  );
  assert.equal(requests.filter((r) => r.q === "slow").length, 1);

  await search.fill("offline");
  const offlineAlert = picker
    .getByRole("alert")
    .filter({ hasText: "could not be loaded" });
  await expect(offlineAlert).toBeVisible();
  offline = false;
  await offlineAlert.getByRole("button", { name: "Retry" }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("RECOVERED");
  await expect(
    picker.getByText(
      "All 1 matching trending tokens loaded. Clanker has no next page.",
    ),
  ).toBeVisible();
  assert.deepEqual(errors, []);
  console.log(
    "H0/L2 Clanker version labels, picker selection, duplicate-only pages, cursor cycle recovery, rapid search/tab changes, cache reuse and HTTP retry passed.",
  );
} finally {
  await browser.close();
}

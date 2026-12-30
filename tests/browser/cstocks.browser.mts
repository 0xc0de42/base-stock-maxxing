/** Run against the configured Next app, or run npm run test:cstocks -- --fixture for an isolated shell.
 * The issuer directory, route policy, v2 service and picker are real. Block observations are fixtures. */
import assert from "node:assert/strict";
import { silentLogger } from "../helpers/log.mts";
import { chromium, expect } from "@playwright/test";
import { ok, some, none } from "@fusion/catalog-contracts";
import { populatedRow } from "@fusion/catalog-contracts/fixtures";
import { decodeReadDeployments } from "../../backend/src/assets/deployment.js";
import { createAssetLoadServiceV2 } from "../../backend/src/assets/loadV2.js";
import { basePin } from "../helpers/backend-settings.mjs";
import { pickerShell } from "../helpers/picker-shell.mts";
import { stockDirectory } from "../helpers/stock-directory.mts";
import { launchRow } from "../unit/catalog/fixtures/observations.mts";
import { normalizeCatalog } from "../../backend/src/assets/normalize.js";

async function configured(origin: string) {
  const config: unknown = await (await fetch(new URL("/api/config", origin))).json();
  assert(config && typeof config === "object" && "manifest" in config, "Expected a configured Next app");
  const decoded = decodeReadDeployments(config.manifest, basePin);
  assert(decoded.kind === "ok");
  return decoded.value[0].manifest;
}

const factory = "0x" + "a".repeat(40);
const shell = process.argv.includes("--fixture") ? await pickerShell(factory) : undefined;
const origin = shell?.origin ?? process.env.FRONTEND_URL ?? "http://127.0.0.1:3000";
const manifest = shell ? { chainId: 8453, contracts: { factory } } : await configured(origin);
const execution = manifest.chainId === 31337 ? populatedRow.execution : ({ kind: "source-chain" } as const);
const deploymentId = manifest.contracts.factory.toLowerCase();
const stocks = stockDirectory(deploymentId, execution, {
  number: String(basePin.blockNumber),
  hash: basePin.blockHash,
});
assert.equal(stocks.kind, "ok");
const launch = normalizeCatalog(
  { ...launchRow("0x" + "7".repeat(40), Date.now()), symbol: "CLNKFIX" },
  deploymentId,
  execution,
);
const unexpected: string[] = [];
const load = createAssetLoadServiceV2(
  async () =>
    ok({
      ...stocks.value,
      rows: [...stocks.value.rows, launch],
      clankerRanking: [launch.identity.address],
      sources: [
        ...stocks.value.sources,
        ...(["clanker", "fusion"] as const).map((source) => ({
          source,
          status: "healthy" as const,
          enumeration: "complete" as const,
          fetchedAtMs: some(Date.now()),
          reason: none(),
          refresh: "idle" as const,
        })),
      ],
    }),
  { logger: silentLogger },
);

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE,
});
try {
  for (const viewport of [
    { width: 1440, height: 1000 },
    { width: 390, height: 844 },
  ]) {
    const page = await browser.newPage({ viewport });
    if (shell) await shell.setup(page);
    const errors: string[] = [];
    let resolvedAddresses: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/indexes/components**", (route) => {
      unexpected.push(route.request().url());
      return route.abort();
    });
    await page.route("**/api/v1/load", async (route) => {
      const result = await load(route.request().postDataJSON());
      if (result.status !== 200) errors.push("Unexpected asset load response " + result.status);
      if (result.status === 200 && result.body.kind === "lookup") {
        resolvedAddresses = result.body.rows.map((row) => row.identity.address);
      }
      await route.fulfill({ status: result.status, json: result.body });
    });
    await page.goto(origin);
    assert.deepEqual(errors, []);
    await page.locator("[data-live-block]").first().waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "Launch a market", exact: true }).first().click();
    await page.locator("#fusion-create-name").fill("Stock basket");
    await page.locator("#fusion-create-symbol").fill("BASK");
    await page.getByRole("button", { name: /^02 / }).click();
    const picker = page.locator("#launch-assets");
    const rows = picker.locator("tbody [data-row-key]");
    const search = picker.getByRole("textbox", {
      name: "Search assets",
      exact: true,
    });
    await expect(picker.getByRole("button", { name: "Bankr", exact: true })).toHaveCount(0);
    const picks: string[] = [];
    for (const [tab, symbol] of [
      ["Stocks", "AAPLc"],
      ["Trending", "NVDAc"],
    ]) {
      await picker.getByRole("button", { name: tab, exact: true }).click();
      if (tab === "Stocks") {
        await expect(rows.first()).toContainText("Stock token");
        await expect(rows.filter({ hasText: "CLNKFIX" })).toHaveCount(0);
        const blocked = stocks.value.rows.find((row) => row.capabilities.status === "unavailable");
        assert(blocked);
        await search.fill(blocked.identity.address);
        await expect(rows).toHaveCount(1);
        await expect(rows).toHaveAttribute("aria-disabled", "true");
        await expect(rows).toContainText("Can't be bought yet");
        await rows.dispatchEvent("click");
        await expect(rows).toHaveAttribute("aria-selected", "false");
      } else {
        await expect(rows.first()).toContainText("CLNKFIX");
        await expect(rows.nth(1)).toContainText("Stock token");
      }
      await search.fill(symbol);
      await expect(rows).toHaveCount(1);
      const ticker = rows.getByText(symbol, { exact: true });
      await expect(ticker).toBeVisible();
      await expect(rows).toContainText("Stock token");
      const cells = rows.locator("td");
      await expect(cells).toHaveCount(6);
      for (const i of [2, 3, 4, 5]) {
        await expect(cells.nth(i)).toContainText("—");
      }
      const logo = rows.locator("img");
      await expect(logo).toHaveAttribute("src", /^\/cstocks\/[a-f0-9]{64}\.png$/);
      await logo.scrollIntoViewIfNeeded();
      await expect.poll(() => logo.evaluate((el) => el instanceof HTMLImageElement && el.naturalWidth > 0)).toBe(true);
      const address = await rows.getAttribute("data-row-key");
      assert(address);
      picks.push(address);
      await ticker.click();
      await expect(rows).toHaveAttribute("aria-selected", "true");
      if (tab === "Stocks") await search.clear();
    }
    await picker.getByRole("button", { name: /^Selected/ }).click();
    await expect.poll(() => resolvedAddresses).toEqual(picks);
    await expect(rows).toHaveCount(2);
    await expect(rows).toContainText(["AAPLc", "NVDAc"]);
    await expect(picker.getByText("Updating selected asset details…")).toHaveCount(0);
    await expect(picker.getByRole("alert")).toHaveCount(0);
    for (const [index, address] of picks.entries()) {
      await expect(rows.nth(index)).toHaveAttribute("data-row-key", address);
      await expect(rows.nth(index)).toHaveAttribute("aria-selected", "true");
      await expect(rows.nth(index)).toContainText("Stock token");
    }
    assert.deepEqual(unexpected, [], "Stocks must not request Bankr components or other external feeds");
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("PASS: desktop and mobile Launch picker shows, searches and retains cStocks from Stocks and Trending");
} finally {
  await browser.close();
}

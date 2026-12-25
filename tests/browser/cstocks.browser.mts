/** Run against the configured Next app with node --import ./scripts/register.mjs tests/browser/cstocks.browser.mts.
 * The bundled Stocks provider, collection, v2 service and picker are real. Other feeds are deterministic. */
import assert from "node:assert/strict";
import { backendSettings } from "../helpers/backend-settings.mts";
import { silentLogger } from "../helpers/log.mts";
import { stockFixture } from "../helpers/cstock-market.mjs";
import { chromium, expect } from "@playwright/test";
import { ok } from "@fusion/catalog-contracts";
import { populatedRow } from "@fusion/catalog-contracts/fixtures";
import { createAssetCollection } from "../../backend/src/assets/collection.js";
import { decodeReadDeployments } from "../../backend/src/assets/deployment.js";
import { createAssetLoadServiceV2 } from "../../backend/src/assets/loadV2.js";
import { createProviderReader } from "../../backend/src/catalog/providers.js";
import { basePin } from "../helpers/backend-settings.mjs";
import { BASE_CLANKER_DEPLOYMENTS } from "../../packages/catalog-domain/src/clanker-deployments.js";

const origin = process.env.FRONTEND_URL ?? "http://127.0.0.1:3000";
const config: unknown = await (await fetch(new URL("/api/config", origin))).json();
assert(config && typeof config === "object" && "manifest" in config, "Expected a configured Next app");
const decoded = decodeReadDeployments(config.manifest, basePin);
assert(decoded.kind === "ok");
const { manifest } = decoded.value[0];
const execution = manifest.chainId === 31337 ? populatedRow.execution : { kind: "source-chain" } as const;

const clanker = BASE_CLANKER_DEPLOYMENTS[0];
const unexpected: string[] = [];
const stock = stockFixture();
const provider = createProviderReader(backendSettings(), silentLogger, async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "api.dexscreener.com" || init?.method === "POST") return stock.fetcher(input, init);
  if (url.hostname === "www.clanker.world" && url.pathname === "/api/tokens") {
    return Response.json({ data: [{
      chain_id: 8453, type: clanker.type, factory_address: clanker.factory,
      contract_address: "0x" + "7".repeat(40), name: "Clanker fixture", symbol: "CLNKFIX",
    }], cursor: null });
  }
  unexpected.push(url.href);
  return new Response(null, { status: 503 });
});
const load = createAssetLoadServiceV2(createAssetCollection([{
  deploymentId: manifest.contracts.factory.toLowerCase(), chainId: 8453, execution,
  fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: Date.now() }),
}], provider, { logger: silentLogger }), { logger: silentLogger });

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    const errors: string[] = [];
    let resolvedAddresses: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/indexes/components**", route => {
      unexpected.push(route.request().url());
      return route.abort();
    });
    await page.route("**/api/v1/load", async route => {
      const result = await load(route.request().postDataJSON());
      if (result.status === 200 && result.body.kind === "lookup") {
        resolvedAddresses = result.body.rows.map(row => row.identity.address);
      }
      await route.fulfill({ status: result.status, json: result.body });
    });
    await page.goto(origin);
    await page.locator("[data-live-block]").first().waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "Launch a market", exact: true }).first().click();
    await page.locator("#fusion-create-name").fill("Stock basket");
    await page.locator("#fusion-create-symbol").fill("BASK");
    await page.getByRole("button", { name: /^02 / }).click();
    const picker = page.locator("#launch-assets");
    const rows = picker.locator("tbody [data-row-key]");
    const search = picker.getByRole("textbox", { name: "Search assets", exact: true });
    await expect(picker.getByRole("button", { name: "Bankr", exact: true })).toHaveCount(0);
    const picks: string[] = [];
    for (const [tab, symbol] of [["Stocks", "AAPLc"], ["Trending", "NVDAc"]]) {
      await picker.getByRole("button", { name: tab, exact: true }).click();
      if (tab === "Stocks") {
        await expect(rows.first()).toContainText("Stock token");
        await expect(rows.filter({ hasText: "CLNKFIX" })).toHaveCount(0);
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
        await expect(cells.nth(i)).toContainText(/\d/);
        await expect(cells.nth(i)).not.toContainText("—");
      }
      await expect(cells.nth(2)).toContainText("123.45");
      await expect(cells.nth(3)).toContainText("2.5");
      const logo = rows.locator("img");
      await expect(logo).toHaveAttribute("src", /^\/cstocks\/[a-f0-9]{64}\.png$/);
      await logo.scrollIntoViewIfNeeded();
      await expect.poll(() => logo.evaluate(el => el instanceof HTMLImageElement && el.naturalWidth > 0)).toBe(true);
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

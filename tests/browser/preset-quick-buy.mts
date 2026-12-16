import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { chromium, expect as baseExpect, type Page } from "@playwright/test";
import { Contract, JsonRpcProvider, getAddress } from "ethers";
import { INDEX_ERC20_ABI, STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { save } from "../../scripts/contracts/strategy-journal.mts";
import { addressValue, arrayValue, bigintValue, recordValue, stringValue } from "../helpers/assert-values.cts";
import { endpoint, origin, presetFork, type PresetFork } from "../helpers/preset-fork.mts";
import { verifySettlement } from "../helpers/v6-accounting.mts";
import { cap } from "../helpers/v6-fork.mts";
import { exclusive } from "../helpers/v6-journal.mts";
import { breakdown, button, exact, reviewTrade, row } from "../helpers/v6-review.mts";
import { wallet } from "../helpers/v6-wallet.mts";

const expect = baseExpect.configure({ timeout: 90_000 });
const [mode = "review", view = "List"] = process.argv.slice(2);
assert(["review", "buy"].includes(mode) && ["Grid", "List"].includes(view));
const root = "test-results/preset-browser";
mkdirSync(root, { recursive: true });
const directory = mkdtempSync(root + "/quick-" + view + "-");
const stage = (name: string) => console.log(directory, name);
const rpc = new JsonRpcProvider(endpoint, undefined, { cacheTimeout: -1, pollingInterval: 250 });
const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, { cacheTimeout: -1 });
const browser = await chromium.launch();
const weights = [7000n, 3000n, 0n, 0n, 0n] as const;

async function seeded(fork: PresetFork) {
  const { identity, factory } = fork;
  const creator = addressValue(arrayValue(await rpc.send("eth_accounts", []))[2]);
  const [log] = await rpc.getLogs({ address: identity.manifest.contracts.factory, fromBlock: identity.manifest.deploymentBlock,
    topics: factory.interface.encodeFilterTopics("PortfolioCreated", [creator]) });
  const address = addressValue(factory.interface.decodeEventLog("PortfolioCreated", log.data, log.topics).vault);
  const vault = new Contract(address, STRATEGY_VAULT_ABI, rpc);
  const symbol = stringValue(await vault.symbol());
  assert.match(symbol, /^D00/);
  const assets = await Promise.all(arrayValue(await vault.constituents()).map(async item => {
    const token = addressValue(item);
    const asset = new Contract(token, INDEX_ERC20_ABI, rpc);
    return { token, symbol: stringValue(await asset.symbol()), decimals: Number(bigintValue(await asset.decimals())), tab: "Stocks" };
  }));
  return { address, symbol, fork: { ...fork, identity: { ...identity, creator, assets } } };
}

async function settings(page: Page) {
  const settings = page.getByRole("button", { name: /^Quick buy/i }).first();
  await settings.click();
  const menu = page.getByRole("dialog", { name: "Quick buy", exact: true });
  await menu.getByRole("button", { name: "5", exact: true }).click();
  await menu.getByRole("button", { name: "1%", exact: true }).click();
  await settings.click();
}

async function run() {
  const preset = await presetFork(rpc, app, getAddress("0x0947fb7076bfa307796f8fd533055f6016c6cccc"));
  const { address, symbol, fork } = await seeded(preset);
  stage(symbol);
  save(directory + "/environment.json", { ...fork.identity, mode, view, address, symbol,
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() });
  const buyer = await wallet(browser, fork, directory, "buyer", stage, { touch: true, reloadDuringBuy: view === "Grid" });
  const { page } = buyer;
  const detail = await wallet(browser, fork, directory, "buyer", stage);
  const url = new URL("/portfolio/" + address, origin);
  url.searchParams.set("chainId", "31337");
  url.searchParams.set("factory", fork.identity.manifest.contracts.factory.toLowerCase());
  const start = await fork.head();
  await detail.page.goto(url.href, { waitUntil: "domcontentloaded" });
  const terms = await reviewTrade(detail.page, directory, fork.identity.assets, symbol, "buy", cap, true, weights);
  save(directory + "/detail.json", terms);
  detail.healthy();
  await detail.page.close();
  page.setDefaultTimeout(90_000);
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  await page.locator("[data-live-block]").waitFor();
  await settings(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  const search = page.getByLabel("Search", { exact: true }).first();
  await search.fill(symbol);
  const item = page.locator(`[data-row-key="${address}" i]`);
  const buy = item.locator("[data-fusion-qb]:visible");
  const review = page.getByRole("dialog", { name: "Quick Buy review" });
  for (const width of mode === "review" ? [1440, 390] : []) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1050 });
    for (const layout of ["List", "Grid"]) {
      stage(layout + width);
      await button(page, layout).click();
      await expect(buy).toBeEnabled();
      await expect(buy).toHaveAccessibleName("Buy " + symbol + " · 5");
      await buy.scrollIntoViewIfNeeded();
      await page.screenshot({ path: directory + "/" + layout + width + ".png" });
      await buy.focus();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const top = await page.evaluate(() => scrollY);
      if (width === 390) await buy.tap();
      else await buy.press("Enter");
      await expect(review).toBeVisible();
      await expect(review.getByTitle(address)).toBeVisible();
      assert.equal(await exact(row(review, "Expected shares"), symbol, 18), terms.shares);
      assert.equal(await exact(row(review, "Maximum USDC")), terms.bound);
      await expect(row(review, "Slippage protection")).toHaveText("1%");
      const quoted = await breakdown(page, "buy", true, weights);
      assert.deepEqual(quoted.fee, terms.fee);
      assert.equal(quoted.gross, terms.gross);
      await page.screenshot({ path: directory + "/" + layout + width + "-review.png" });
      if (width === 390) await button(page, "Cancel").tap();
      else await page.keyboard.press("Escape");
      await expect(review).toHaveCount(0);
      await expect(search).toHaveValue(symbol);
      await expect(button(page, layout)).toHaveAttribute("aria-pressed", "true");
      await expect(buy).toBeEnabled();
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(top);
    }
  }
  await page.setViewportSize(view === "List" ? { width: 1440, height: 1050 } : { width: 390, height: 844 });
  await button(page, view).click();
  stage("double-click");
  await buy.dblclick();
  await expect(review).toBeVisible();
  assert.equal(await exact(row(review, "Expected shares"), symbol, 18), terms.shares);
  assert.equal(await exact(row(review, "Maximum USDC")), terms.bound);
  await expect(review.getByTitle(address)).toBeVisible();
  await page.screenshot({ path: directory + "/confirmation.png" });
  const quoted = await breakdown(page, "buy", true, weights);
  assert.deepEqual(quoted.fee, terms.fee);
  assert.equal(quoted.gross, terms.gross);
  assert.deepEqual(await fork.head(), start);
  buyer.healthy();
  if (mode === "review") {
    stage("rejection");
    await buyer.reject(terms, address);
    await expect(item).toContainText(/reject|cancel/i);
    await page.screenshot({ path: directory + "/rejected.png" });
    stage("expired");
    await buy.click();
    await expect(review).toBeVisible();
    // Only the browser sees an expired pending block. The fork stays unchanged.
    await page.route("**/api/rpc", async route => {
      const body: unknown = route.request().postDataJSON();
      const queries = Array.isArray(body) ? arrayValue(body) : [body];
      const pending = queries.map(recordValue).find(q => q.method === "eth_getBlockByNumber" && arrayValue(q.params)[0] === "pending");
      if (!pending) return route.continue();
      const response = await route.fetch();
      const json: unknown = await response.json();
      const replies = Array.isArray(json) ? arrayValue(json) : [json];
      const result = replies.map(recordValue).find(r => r.id === pending.id);
      assert(result);
      recordValue(result.result).timestamp = "0xffffffff";
      await route.fulfill({ response, json });
    });
    await button(page, "Confirm buy").click();
    await expect(item).toContainText(/expired/);
    await page.screenshot({ path: directory + "/expired.png" });
    await page.unroute("**/api/rpc");
    stage("account-change");
    await buy.click();
    await expect(review).toBeVisible();
    await buyer.disconnect();
    await expect(review).toHaveCount(0);
    await expect(item).toContainText(/wallet account or network changed/);
    await page.screenshot({ path: directory + "/disconnected.png" });
    stage("unavailable");
    await page.route("**/api/v1/load", async route => {
      const response = await route.fetch();
      const json = recordValue(await response.json());
      if (json.dictionary) for (const value of Object.values(recordValue(json.dictionary))) {
        const entry = recordValue(value);
        if (addressValue(recordValue(entry.identity).address) !== address) continue;
        const { deploymentId } = recordValue(entry.capabilities);
        entry.capabilities = { status: "unavailable", deploymentId, reason: "route-unavailable" };
      }
      await route.fulfill({ response, json });
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await search.fill(symbol);
    await expect(buy).toBeDisabled();
    await page.screenshot({ path: directory + "/unavailable.png" });
    buyer.healthy();
    assert.deepEqual(await fork.head(), start);
    return;
  }
  exclusive(root + "/" + fork.identity.deployment.hash + "-quick-" + view + ".json", { directory });
  const mined = await buyer.sign(terms, address);
  const settlement = await verifySettlement(fork, mined, terms, address);
  save(directory + "/settlement.json", settlement);
  await page.screenshot({ path: directory + "/submitted.png" });
  await page.goto(url.href, { waitUntil: "domcontentloaded" });
  await expect(row(page, "Your shares").locator("span[title]")).toBeVisible();
  assert.equal(await exact(row(page, "Your shares"), symbol, 18), settlement.direct.after.shares);
  await page.screenshot({ path: directory + "/position.png", fullPage: true });
  buyer.healthy();
}

try {
  stage("preflight");
  await run();
  save(directory + "/result.json", { status: "passed" });
  stage("passed");
} catch (error) {
  for (const [i, page] of browser.contexts().flatMap(context => context.pages()).entries()) {
    console.log((await page.locator("body").innerText()).slice(-800));
    await page.screenshot({ path: directory + "/failure-" + i + ".png", fullPage: true });
  }
  throw error;
} finally {
  await browser.close();
  rpc.destroy();
  app.destroy();
}

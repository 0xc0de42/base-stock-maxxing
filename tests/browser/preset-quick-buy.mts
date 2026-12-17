import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { chromium, expect as baseExpect, type Page } from "@playwright/test";
import { Contract, JsonRpcProvider, getAddress, id, isError } from "ethers";
import { ALLOCATOR_ABI, INDEX_ERC20_ABI, STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { save } from "../../scripts/contracts/strategy-journal.mts";
import { addressValue, arrayValue, bigintValue, recordValue, stringValue } from "../helpers/assert-values.cts";
import { endpoint, origin, presetFork, type PresetFork } from "../helpers/preset-fork.mts";
import { reconnect } from "../helpers/static-recovery.mts";
import { verifyExecution, verifySettlement } from "../helpers/v6-accounting.mts";
import { cap } from "../helpers/v6-fork.mts";
import { exclusive } from "../helpers/v6-journal.mts";
import { breakdown, button, exact, reviewTrade, row } from "../helpers/v6-review.mts";
import { wallet } from "../helpers/v6-wallet.mts";

const expect = baseExpect.configure({ timeout: 90_000 });
const [mode = "review", view = "List", roles = "default", target] = process.argv.slice(2);
assert(roles === "default" || roles === "acceptance");
assert(!target || mode === "review" || mode === "roundtrip");
assert(mode !== "roundtrip" || target);
assert(["review", "buy", "nested", "roundtrip"].includes(mode) && ["Grid", "List"].includes(view));
const root = "test-results/preset-browser";
mkdirSync(root, { recursive: true });
const directory = mkdtempSync(root + "/quick-" + view + "-");
const stage = (name: string) => console.log(directory, name);
const rpc = new JsonRpcProvider(endpoint, undefined, { cacheTimeout: -1, pollingInterval: 250 });
const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, { cacheTimeout: -1 });
const browser = await chromium.launch();

async function selectedVault(fork: PresetFork) {
  const { identity, factory } = fork;
  const seeder = addressValue(arrayValue(await rpc.send("eth_accounts", []))[2]);
  const launches = await rpc.getLogs({ address: identity.manifest.contracts.factory, fromBlock: identity.manifest.deploymentBlock,
    topics: factory.interface.encodeFilterTopics("PortfolioCreated", [seeder]) });
  const log = launches[mode === "nested" ? 2 : 0];
  const address = target ? addressValue(target) : addressValue(factory.interface.decodeEventLog("PortfolioCreated", log.data, log.topics).vault);
  const vault = new Contract(address, STRATEGY_VAULT_ABI, rpc);
  const symbol = stringValue(await vault.symbol());
  assert.equal(await factory.isVault(address), true);
  const creator = addressValue(await vault.creator());
  const nested = bigintValue(await vault.nestingDepth()) === 1n;
  const allocator = new Contract(addressValue(await vault.allocator()), ALLOCATOR_ABI, rpc);
  const weights = await Promise.all([0, 1, 2, 3, 4].map(async i => bigintValue(await allocator.weights(i))));
  const [rate, sellRate] = arrayValue(await vault.fees()).map(bigintValue);
  assert.equal(rate, sellRate);
  assert.notEqual(creator, identity.buyer);
  if (!target) {
    assert.equal(creator, seeder);
    assert.equal(nested, mode === "nested");
    assert.deepEqual(weights, [7000n, 3000n, 0n, 0n, 0n]);
    assert.equal(rate, 2_000_000n);
    assert.equal(symbol, nested ? "D0003" : "D0001");
  }
  if (target && mode === "roundtrip") {
    const seeded = [launches[0], launches[2]].map(item =>
      addressValue(factory.interface.decodeEventLog("PortfolioCreated", item.data, item.topics).vault));
    assert(!seeded.includes(address), "Use the dedicated seeded modes");
  }
  if (mode === "nested") {
    assert.equal(await vault.name(), "Tech Basket of Baskets");
    const children = launches.slice(0, 2).map(item =>
      addressValue(factory.interface.decodeEventLog("PortfolioCreated", item.data, item.topics).vault));
    assert.deepEqual(arrayValue(await vault.constituents()).map(addressValue).sort(), children.sort());
  }
  const assets = await Promise.all(arrayValue(await vault.constituents()).map(async item => {
    const token = addressValue(item);
    const asset = new Contract(token, INDEX_ERC20_ABI, rpc);
    return { token, symbol: stringValue(await asset.symbol()), decimals: Number(bigintValue(await asset.decimals())), tab: "Stocks" };
  }));
  return { address, symbol, nested, weights, rate, fork: { ...fork, identity: { ...identity, creator, assets } } };
}

async function settings(page: Page) {
  const settings = page.getByRole("button", { name: /^Quick buy/i }).first();
  await settings.click();
  const menu = page.getByRole("dialog", { name: "Quick buy", exact: true });
  await menu.getByRole("button", { name: "5", exact: true }).click();
  await menu.getByRole("button", { name: "1%", exact: true }).click();
  await settings.click();
}

async function run(roles: "default" | "acceptance") {
  const preset = await presetFork(rpc, app, getAddress("0x0947fb7076bfa307796f8fd533055f6016c6cccc"), roles);
  const { address, symbol, nested, weights, rate, fork } = await selectedVault(preset);
  stage(symbol);
  save(directory + "/environment.json", { ...fork.identity, mode, view, roles, address, symbol,
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() });
  const buyer = await wallet(browser, fork, directory, "buyer", stage, { touch: true, reloadDuringBuy: view === "Grid" });
  const { page } = buyer;
  const detail = await wallet(browser, fork, directory, "buyer", stage);
  const url = new URL("/portfolio/" + address, origin);
  url.searchParams.set("chainId", "31337");
  url.searchParams.set("factory", fork.identity.manifest.contracts.factory.toLowerCase());
  const start = await fork.head();
  await detail.page.goto(url.href, { waitUntil: "domcontentloaded" });
  const terms = await reviewTrade(detail.page, directory, fork.identity.assets, symbol, "buy", cap, !nested, weights, rate);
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
      const quoted = await breakdown(page, "buy", !nested, weights, rate);
      assert.deepEqual(quoted.fee, terms.fee);
      assert.equal(quoted.gross, terms.gross);
      assert.equal(quoted.childFee, terms.childFee);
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
  const quoted = await breakdown(page, "buy", !nested, weights, rate);
  assert.deepEqual(quoted.fee, terms.fee);
  assert.equal(quoted.gross, terms.gross);
  assert.equal(quoted.childFee, terms.childFee);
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
    await page.unrouteAll({ behavior: "wait" });
    buyer.healthy();
    assert.deepEqual(await fork.head(), start);
    return;
  }
  const { deployment, buyer: holder, creator } = fork.identity;
  const vault = new Contract(address, STRATEGY_VAULT_ABI, rpc);
  const creatorShares = bigintValue(await vault.balanceOf(creator));
  const legacy = !target && roles === "default";
  const scope = legacy ? (nested ? "nested" : "quick") : [address, holder, mode].join("-");
  exclusive([root + "/" + deployment.hash, scope, view].join("-") + ".json", { directory, mode, address, holder, view });
  const mined = await buyer.sign(terms, address);
  const settlement = await verifySettlement(fork, mined, terms, address);
  save(directory + "/settlement.json", settlement);
  await page.screenshot({ path: directory + "/submitted.png" });
  await page.goto(url.href, { waitUntil: "domcontentloaded" });
  await expect(row(page, "Your shares").locator("span[title]")).toBeVisible();
  assert.equal(await exact(row(page, "Your shares"), symbol, 18), settlement.direct.after.shares);
  await page.screenshot({ path: directory + "/position.png", fullPage: true });
  buyer.healthy();
  if (mode === "buy") return;
  const entry = verifyExecution(mined.receipt, settlement, fork.identity.manifest, true);
  save(directory + "/buy-economics.json", entry);
  if (mode === "nested") {
    assert.equal(settlement.children.length, 2);
    assert.equal(entry.swaps.legs.length, 4);
  }
  if (target) await reconnect(buyer, directory, settlement.hash, settlement.direct.after.shares, symbol);
  const purchased = settlement.direct.shares;
  let previous = settlement;
  for (const step of target ? ["half", "exit"] : ["exit"]) {
    const dir = directory + "/" + step;
    mkdirSync(dir);
    const shares = step === "half" ? purchased / 2n : previous.direct.after.shares - settlement.direct.before.shares;
    const seller = await wallet(browser, fork, dir, "buyer", stage);
    await seller.page.goto(url.href, { waitUntil: "domcontentloaded" });
    const head = await fork.head();
    const call = { from: holder, blockTag: head.number };
    const deadline = head.timestamp + 300;
    const proceeds = bigintValue(await vault.redeemQuote.staticCall(shares, 1n, deadline, call));
    assert(proceeds > 0n);
    await assert.rejects(vault.redeemQuote.staticCall(shares, proceeds + 1n, deadline, call),
      (cause: unknown) => isError(cause, "CALL_EXCEPTION") && cause.data === id("Slippage()").slice(0, 10));
    assert.equal(await vault.balanceOf(holder), previous.direct.after.shares);
    for (const asset of previous.direct.after.holdings) {
      assert.equal(await vault.collateralBalance(asset.token), asset.collateral);
    }
    save(dir + "/minimum.json", { head, proceeds, rejectedMinimum: proceeds + 1n });
    const sale = await reviewTrade(seller.page, dir, fork.identity.assets, symbol, "sell", shares, !nested, weights, rate);
    const sold = await seller.sign(sale, address);
    const exit = await verifySettlement(fork, sold, sale, address);
    save(dir + "/settlement.json", exit);
    const economics = verifyExecution(sold.receipt, exit, fork.identity.manifest, false);
    save(dir + "/economics.json", economics);
    if (mode === "nested") {
      assert.equal(exit.children.length, 2);
      assert.equal(economics.swaps.legs.length, 4);
    }
    assert.equal(exit.wallet.before, previous.wallet.after);
    assert.equal(exit.wallet.after - exit.wallet.before, proceeds);
    assert.equal(await vault.balanceOf(creator), creatorShares);
    previous = exit;
    seller.healthy();
  }
  assert.equal(previous.direct.after.shares, settlement.direct.before.shares);
  assert.equal(previous.direct.after.supply, settlement.direct.before.supply);
  buyer.healthy();
}

try {
  stage("preflight");
  await run(roles);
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

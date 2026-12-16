import assert from "node:assert/strict";
import path from "node:path";
import { expect as baseExpect, type Locator, type Page } from "@playwright/test";
import { parseUnits } from "ethers";
import { recordValue, stringValue } from "./assert-values.cts";

const expect = baseExpect.configure({ timeout: 60_000 });

export const stocks = [
  { symbol: "AAPLc", token: "0xb200000000000000000000C2e324d24d7eEcd1fb", tab: "Stocks", kind: 1n,
    image: "frontend/public/cstocks/873819f4b14efe44b94abecbc8e8864d2998163abd0ca55b449ee6eb07d0d94c.png" },
  { symbol: "NVDAc", token: "0xb20000000000000000000078ee7ce2fE4908108C", tab: "Stocks", kind: 1n,
    image: "frontend/public/cstocks/1fee9b7a44e800d438dd9d96c3283e05784c925c2c871a48ff735950740b551a.png" },
];

export async function capture(page: Page, directory: string, stage: string) {
  const initial = page.viewportSize();
  assert(initial);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? initial.height : 844 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo({ top: 0, behavior: "instant" });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.screenshot({ path: path.join(directory, `${stage}-${width}.png`), animations: "disabled", fullPage: true });
  }
  await page.setViewportSize(initial);
}

export async function checkImage(image: Locator, source: string) {
  await expect(image).toHaveAttribute("src", source);
  await image.scrollIntoViewIfNeeded();
  await expect.poll(() => image.evaluate(img => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0)).toBe(true);
}

export async function checkMetadata(uri: string, origin: URL, symbol: string, image: string) {
  const url = new URL(uri);
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert.equal(uri, `http://${url.hostname}:${origin.port}${url.pathname}`);
  assert.match(url.pathname, /^\/api\/identity\/[a-f0-9]{64}$/);
  const response = await fetch(url, { redirect: "error" });
  assert.equal(response.status, 200);
  const stored = recordValue(await response.json());
  assert.equal(stored.symbol, symbol);
  assert.equal(stored.image, image);
}

export async function configureFees(page: Page, preview: boolean) {
  await expect(page.locator("#fusion-vault-buyTax")).toHaveValue("2");
  await expect(page.locator("#fusion-vault-sellTax")).toHaveValue("2");
  const weight = (name: string) => page.getByLabel(`${name} %`, { exact: true });
  const cards = page.locator("#launch-fees fieldset button[aria-pressed]:not([aria-label])");
  await expect(cards).toHaveCount(4);
  await expect(weight("Basket accumulation")).toHaveValue("70");
  await expect(weight("Creator")).toHaveValue("30");
  for (const name of ["Lighter LLP", "Hyperliquid HLP", "Revvy"]) await expect(cards.filter({ hasText: name })).toHaveCount(0);
  for (const name of ["Buyback & burn", "Avantis"]) {
    const card = cards.filter({ hasText: name });
    await expect(card).toHaveAttribute("aria-pressed", "false");
    await expect(card).toBeEnabled();
  }
  if (preview) {
    for (const [name, percent] of [["Basket accumulation", "60"], ["Creator", "10"]]) {
      await weight(name).fill(percent);
      await weight(name).press("Enter");
    }
    await cards.filter({ hasText: "Avantis" }).click();
    await expect(weight("Avantis")).toHaveValue("30");
    await expect(page.locator("#launch-fees fieldset")).toContainText("60% basket accumulation and 40% creator claim");
  }
}

async function exactAmount(container: Locator, symbol: string, decimals: number) {
  const title = stringValue(await container.locator("span[title]").getAttribute("title"));
  assert(title.endsWith(" " + symbol), title);
  return parseUnits(title.split(" ")[0], decimals);
}

export async function readReview(page: Page, stock: string, symbol: string, preview: boolean) {
  const basket = page.getByLabel("Basket composition").locator("li");
  await expect(basket).toHaveCount(1);
  await expect(basket).toContainText("100%");
  const terms = page.getByLabel("Vault fee terms");
  await expect(terms).toContainText(preview ? "60% basket accumulation · 40% creator claim" : "70% basket accumulation · 30% creator claim");
  if (preview) await expect(terms).toContainText("60% Basket accumulation · 10% Creator · 30% Avantis");
  await expect(page.getByText("Slippage", { exact: true }).locator("..").locator("dd")).toHaveText("1%");
  const fee = (label: string) => exactAmount(page.getByLabel("Fee breakdown").getByText(label, { exact: true }).locator(".."), "USDC", 6);
  const amount = await exactAmount(basket, stock, 8);
  const shares = await exactAmount(page.getByText("Estimated shares to your wallet", { exact: true }).locator(".."), symbol, 18);
  const fees = { gross: await fee("Estimated USDC spend (gross)"), totalFee: -await fee("Buy fee"),
    protocolFee: await fee("Protocol share"), creatorFee: await fee("Creator"), accumulationFee: await fee("Basket accumulation") };
  assert(amount > 0n && shares > 0n && fees.gross * 10_100n <= 5_000_000n * 10_000n);
  assert.equal(shares, (fees.gross - fees.totalFee) * 10n ** 12n);
  return { amount, shares, fees };
}

export interface Launched {
  address: string;
  symbol: string;
  shares: bigint;
  image: string;
  uri: string;
}

export const marketRow = (page: Page, address: string) => page.locator(`li[data-row-key="${address}" i]`);

export async function checkMarkets(page: Page, launches: Launched[]) {
  await expect(page.getByPlaceholder("Search markets by name, ticker or address")).toHaveValue("");
  await expect(page.locator("li[data-row-key], [data-fusion-empty]").first()).toBeVisible();
  for (const launch of launches) {
    const row = marketRow(page, launch.address);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(launch.symbol);
    await checkImage(row.locator("img"), launch.image);
  }
  return page.locator("li[data-row-key]").evaluateAll(rows => rows.map(row => row.getAttribute("data-row-key")));
}

export async function checkDetail(page: Page, launch: Launched, factory: string) {
  await expect(page.getByRole("heading", { name: launch.symbol, exact: true })).toBeVisible();
  await expect(page).toHaveURL(url => url.pathname.toLowerCase() === "/portfolio/" + launch.address.toLowerCase()
    && url.searchParams.get("factory") === factory.toLowerCase() && url.searchParams.get("chainId") === "31337");
  const holding = page.getByText("Your shares", { exact: true }).locator("..").locator("dd");
  await expect(holding.locator("span[title]")).toBeVisible();
  assert.equal(await exactAmount(holding, launch.symbol, 18), launch.shares);
}

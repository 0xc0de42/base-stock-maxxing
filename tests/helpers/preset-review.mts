import { origin } from "./preset-fork.mts";
import assert from "node:assert/strict";
import { expect as baseExpect, type Locator, type Page } from "@playwright/test";
import { formatUnits, parseUnits } from "ethers";
import { formatTokenAmount } from "../../frontend/src/fusion/live/units.js";
import { feeOracle } from "./vault-fee-oracle.cts";
import { stringValue } from "./assert-values.cts";
import { capture, checkDetail, checkImage, checkMetadata, feeCards, stocks, type Launched } from "./launch-pair.mts";
import { cap, rate, weights, type Asset, type BrowserFork } from "./preset-inputs.mts";

const expect = baseExpect.configure({ timeout: 90_000 });
type Launch = keyof typeof weights;
export const staticWeights = [0n, 10_000n] as const;
export const staticRate = 1_000_000n;
const labels = ["Basket accumulation", "Creator"];
export type Stage = (name: string) => void;
export const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).first();

export async function selectFees(page: Page, kind: Launch, historical = false) {
  await expect(page.locator("#fusion-vault-buyTax")).toHaveValue("2");
  await expect(page.locator("#fusion-vault-sellTax")).toHaveValue("2");
  await expect(page.locator("#launch-fees")).toContainText("Fixed at launch");
  const card = (name: string) => feeCards(page)
    .filter({ has: page.getByText(name, { exact: true }) });
  // This deployment cannot settle it, so the launch form does not offer it.
  await expect(card("Buyback & burn")).toHaveCount(0);
  await expect(feeCards(page)).toHaveCount(2);
  if (historical) {
    await page.locator("#fusion-vault-buyTax").fill("1");
    await page.locator("#fusion-vault-sellTax").fill("1");
    await card(labels[0]).click();
  }
  const wanted = historical ? staticWeights : weights[kind];
  const field = (i: number) => page.getByLabel(labels[i] + " %", { exact: true });
  for (const i of [0, 1]) {
    if (wanted[i] === 0n) continue;
    const value = String(wanted[i] / 100n);
    await field(i).fill(value);
    await field(i).press("Enter");
    await expect(field(i)).toHaveValue(value);
  }
  for (const [i, value] of wanted.slice(0, labels.length).entries()) {
    if (value === 0n) await expect(field(i)).toHaveCount(0);
    else await expect(field(i)).toHaveValue(String(value / 100n));
  }
}

export async function exact(container: Locator, symbol = "USDC", decimals = 6) {
  // Visible amounts are rounded. Use the same exact hover values as the V5 driver.
  const title = stringValue(await container.locator("span[title]").getAttribute("title"));
  assert(title.endsWith(" " + symbol));
  return parseUnits(title.slice(0, -1 - symbol.length), decimals);
}
export const row = (container: Locator | Page, label: string | RegExp) =>
  container.locator("dt").filter({ hasText: typeof label === "string" ? new RegExp("^" + label.replace(/[()]/g, "\\$&") + "$") : label })
    .locator("..").locator("dd");

export async function breakdown(page: Page, kind: Launch | "buy" | "sell", directOnly = kind === "control",
  tuple: readonly bigint[] = weights[directOnly ? "control" : "parent"], feeRate: bigint = rate) {
  const selling = kind === "sell";
  const netLabel = selling ? "Estimated USDC to your wallet" : kind === "buy" ? "Net into the vault" : "Seed capital after fee";
  const table = page.getByLabel("Fee breakdown", { exact: true });
  await expect(table).toContainText(netLabel);
  const gross = await exact(row(table, selling ? "Estimated sale proceeds (gross)" : "Estimated USDC spend (gross)"));
  const fee = feeOracle(gross, feeRate, tuple);
  assert(gross > fee.totalFee && fee.totalFee > 0n);
  assert.equal(await exact(row(table, selling ? "Sell fee" : "Buy fee")), -fee.totalFee);
  assert.equal(await exact(row(table, "Protocol share")), fee.protocol);
  assert.equal(await exact(row(table, netLabel)), gross - fee.totalFee);
  const amounts = [fee.basket, fee.creator];
  for (const [i, label] of labels.entries()) {
    assert.equal(await exact(row(table, label)), amounts[i], label);
  }
  const nested = page.getByLabel("Fees including child vaults");
  if (directOnly) {
    await expect(nested).toHaveCount(0);
    return { gross, fee, rate: feeRate, weights: tuple, childFee: 0n };
  }
  const childFee = await exact(row(nested, selling ? "Child vault sell fees" : "Child vault buy fees"));
  assert(childFee > 0n);
  assert.equal(await exact(row(nested, /^Total vault fees/)), childFee + fee.totalFee);
  return { gross, fee, rate: feeRate, weights: tuple, childFee };
}

function canonicalRows(rows: { token: string; amount: bigint }[], permitZero = false) {
  assert(rows.every(item => item.amount > 0n || (permitZero && item.amount === 0n)));
  return rows.sort((a, b) => BigInt(a.token) < BigInt(b.token) ? -1 : 1);
}

export async function reviewLaunch(page: Page, directory: string, identity: Pick<BrowserFork["identity"], "assets" | "instance">, kind: Launch,
  stage: Stage, mode: "funded" | "review" | "inline" | "historical" | "mixed", staticSymbol = "BIGTECH") {
  const historical = mode === "historical";
  if (historical) assert.equal(kind, "control");
  const parent = kind === "parent";
  const name = mode === "mixed" ? "Mixed market" : historical ? "Apple and Microsoft" : parent ? "vault Mixed Basket" : "vault Control";
  const symbol = historical ? staticSymbol : (mode === "inline" || mode === "mixed") ? (mode === "mixed" ? "ME" : "RT") + identity.assets[0].token.slice(2, 8).toUpperCase()
    : (parent ? "MX" : "CT") + identity.instance.slice(2, 8).toUpperCase();
  const assets = parent || historical || mode === "mixed" ? identity.assets : identity.assets.slice(0, 1);
  stage(kind + "-identity");
  await button(page, "Launch a market").click();
  const ticker = page.locator("#fusion-create-symbol");
  await expect(ticker).toHaveValue("");
  await page.locator("#fusion-create-name").fill(name);
  await ticker.fill(symbol);
  // A large image causes L4 to POST metadata. Keep inspection read-only by
  // using an inline identity and reserve upload verification for funded runs.
  let image: string | undefined;
  if (mode === "funded") {
    await page.locator("#launch-image").setInputFiles(stocks[parent ? 0 : 1].image);
    const logo = page.locator('label[for="launch-image"] img');
    await expect(logo).toHaveAttribute("src", /^data:image\//);
    image = stringValue(await logo.getAttribute("src"));
  }
  await capture(page, directory, kind + "-L1");

  stage(kind + "-basket");
  await button(page, "02 Basket").click();
  const picker = page.locator("#launch-assets");
  for (const asset of assets) {
    stage(kind + "-pick-" + asset.tab.toLowerCase());
    await picker.getByRole("button", { name: asset.tab, exact: true }).click();
    await picker.locator("input").first().fill(asset.token);
    const pick = picker.locator(`[data-row-key="${asset.token}" i]`);
    await pick.click();
    await expect(pick).toHaveAttribute("aria-selected", "true");
  }
  stage(kind + "-routes");
  await expect(page.locator("#launch-weights")).toContainText("All assigned");
  await expect(page.getByLabel("Selected asset funding routes").getByRole("listitem")
    .filter({ hasText: ": Ready" })).toHaveCount(assets.length);
  await capture(page, directory, kind + "-L2");

  stage(kind + "-fees");
  await button(page, "03 Fee").click();
  await selectFees(page, kind, historical);
  await capture(page, directory, kind + "-L3");
  stage(kind + "-review");
  await page.getByRole("button", { name: /^04 / }).click();
  const quote = await readLaunch(page, kind, assets, symbol, historical);
  stage(kind + "-quoted");
  if (image) await checkImage(page.locator("#launch-summary img").first(), image);
  await capture(page, directory, kind + "-L4");
  return { image, review: { ...quote, kind, name, symbol, bound: cap, ...((mode === "inline" || mode === "mixed" || historical) && { inline: true }) } };
}

export async function readLaunch(page: Page, kind: Launch, assets: Asset[], symbol: string, historical = false) {
  const quote = historical ? await breakdown(page, kind, true, staticWeights, staticRate) : await breakdown(page, kind);
  await expect(row(page, "Slippage")).toHaveText("1%");
  await expect(row(page, "First purchase").first()).toHaveText("5 USDC");
  const terms = page.getByLabel("Vault fee terms");
  for (const side of ["Buy fee", "Sell fee"]) await expect(row(terms, side)).toHaveText(historical ? "1%" : "2%");
  for (const [i, bps] of quote.weights.entries()) {
    if (bps > 0n) await expect(terms).toContainText(`${bps / 100n}% ${i === 0 ? "basket" : "creator"}`);
  }
  const basket = page.getByLabel("Basket composition").locator("li");
  await expect(basket).toHaveCount(assets.length);
  const rows = canonicalRows(await Promise.all(assets.map(async (asset, i) => {
    const item = basket.nth(i);
    await expect(item).toContainText(assets.length === 2 ? "50%" : kind === "parent" ? (i === 0 ? "33.34%" : "33.33%") : "100%");
    return { token: asset.token, amount: await exact(item, asset.symbol, asset.decimals) };
  })));
  const shares = await exact(row(page, "Estimated shares to your wallet"), symbol, 18);
  assert.equal(shares, (quote.gross - quote.fee.totalFee) * 10n ** 12n);
  assert(quote.gross * 10_100n <= cap * 10_000n);
  return { ...quote, rows, shares };
}

export async function reviewTrade(page: Page, directory: string, assets: Asset[], symbol: string,
  side: "buy" | "sell", amount: bigint, directOnly = false, tuple?: readonly bigint[], feeRate: bigint = rate) {
  const buy = side === "buy";
  await button(page, buy ? "Buy with USDC" : "Sell to USDC").click();
  await page.getByLabel(buy ? "USDC to spend" : "Shares to sell", { exact: true }).fill(formatUnits(amount, buy ? 6 : 18));
  await expect(page.getByLabel("Action slippage percent")).toHaveValue("1");
  await button(page, "Review quote").click();
  const quote = await breakdown(page, side, directOnly, tuple, feeRate);
  const bound = await exact(row(page, buy ? "Maximum spend" : "Minimum received after fee"));
  const shareRow = row(page, buy ? "Shares minted" : "Shares sold");
  const shares = await exact(shareRow, symbol, 18);
  assert(shares > 0n && bound > 0n);
  if (buy) {
    assert.equal(bound, amount);
    assert(quote.gross * 10_100n <= bound * 10_000n);
  } else {
    assert.equal(shares, amount);
    assert.equal(bound, (quote.gross - quote.fee.totalFee) * 9900n / 10_000n);
  }
  const rows = canonicalRows(await Promise.all(assets.map(async asset => {
    const basket = page.getByRole("heading", { name: buy ? "Bought for the basket" : "Taken from the basket" }).locator("..");
    const line = row(basket, asset.symbol);
    return { token: asset.token, amount: await exact(line, asset.symbol, asset.decimals) };
  })), !buy);
  await capture(page, directory, side + "-review");
  return { ...quote, kind: side, directOnly, rows, shares, bound };
}

export type Review = Awaited<ReturnType<typeof reviewLaunch>>["review"] | Awaited<ReturnType<typeof reviewTrade>>;

export async function detail(page: Page, launch: Launched, factory: string) {
  // Receipts can reach the journal before the account snapshot refreshes.
  await expect(row(page, "Your shares").locator("span[title]")).toHaveAttribute("title",
    formatTokenAmount(launch.shares, 18) + " " + launch.symbol);
  await checkDetail(page, launch, factory);
  const heading = page.getByRole("heading", { name: launch.symbol, exact: true });
  await checkImage(heading.locator("xpath=ancestor::section[1]").locator("img").first(), launch.image);
  await checkMetadata(launch.uri, origin, launch.symbol, launch.image);
}

/** Combined-launch UI states on the real shell, with a typed fixture port in place of Plan B services.
 * Stock rows and icons come from the running frontend's /api/v1/load (FRONTEND_URL). No wallet or chain is used.
 * This proves rendering and state handling only; it is not evidence of a working Plan B launch. */
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium, expect, type Page } from "@playwright/test";
import { frontend, frontendRequire } from "../helpers/paths.cts";
import type { FixtureScenario } from "./fixtures/combined-port.ts";

const origin = process.env.FRONTEND_URL ?? "http://127.0.0.1:13100";
const output = process.env.EVIDENCE_DIR ?? "test-results/fusion-ui-correction/after/combined";
await mkdir(output, { recursive: true });
const config = await (await fetch(new URL("/api/config", origin))).json() as { manifest: { chainId: number; contracts: { factory: string } } };
const catalog = JSON.parse(await readFile(path.join(frontend, "../backend/src/catalog/cstocks.json"), "utf8")) as { tokens: Array<{ address: string; symbol: string; decimals: number }> };
const stocks = catalog.tokens.map(({ address, symbol, decimals }) => ({ address, symbol, decimals }));

const bundle = await build({
  stdin: { resolveDir: frontend, loader: "tsx", contents: `
    import { useEffect, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { FusionView } from "./src/fusion/FusionView";
    import messages from "./src/fusion/i18n.json";
    import { createFixturePort, DEFAULT_SCENARIO } from ${JSON.stringify(path.resolve("tests/browser/fixtures/combined-port.ts"))};
    const scenario = () => ({ ...DEFAULT_SCENARIO, ...(window.__combinedScenario ?? {}) });
    const port = createFixturePort({ useState, useEffect }, ${JSON.stringify(stocks)}, scenario);
    const factory = ${JSON.stringify(config.manifest.contracts.factory)}, chainId = ${config.manifest.chainId};
    const account = "0x000000000000000000000000000000000000bEEF";
    const backend = { async loadShell() {
      return { kind: "ok", value: { now: Math.floor(Date.now() / 1000), indexes: [], scope: "fixture:" + factory,
        live: { factory, chainId, block: { number: 1, hash: "0x" + "1".repeat(64), timestamp: Math.floor(Date.now() / 1000) }, warnings: [], markets: [] } } };
    } };
    function App() {
      const [wallet, setWallet] = useState(scenario().wallet);
      useEffect(() => { const update = () => setWallet(scenario().wallet); window.addEventListener("combined:scenario", update); return () => window.removeEventListener("combined:scenario", update); }, []);
      return <FusionView runtime={{
        backend, indexClient: { manifest: { chainId, contracts: { factory } } }, combined: port,
        wallet: { available: true, address: wallet === "disconnected" ? undefined : account, isConnected: wallet !== "disconnected", isWrongNetwork: wallet === "wrong-network",
          connect() { window.__walletPrompts = (window.__walletPrompts ?? 0) + 1; }, async switchChain() { window.__walletPrompts = (window.__walletPrompts ?? 0) + 1; } },
        i18n: { locale: "en", t: (key, _, params) => Object.entries(params ?? {}).reduce((text, [name, value]) => text.replaceAll("{" + name + "}", String(value)), messages.en[key] ?? key) },
        quickBuy: { busy: false, confirmations: 0, supports: () => true, buy() { throw Error("Unexpected Quick Buy"); } },
        notify: { success() {}, error(message) { throw Error(message); }, warning() {}, info() {} },
      }} />;
    }
    createRoot(document.querySelector("main")).render(<App />);
  ` },
  tsconfig: path.join(frontend, "tsconfig.json"),
  bundle: true, platform: "browser", format: "iife", jsx: "automatic", write: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
const postcss = frontendRequire("postcss"), tailwind = frontendRequire("tailwindcss");
const styles = path.join(frontend, "app/globals.css");
const css = await postcss([tailwind({ content: [path.join(frontend, "src/**/*.{ts,tsx}")] })]).process(await readFile(styles, "utf8"), { from: styles });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

async function open(page: Page, scenario: Partial<FixtureScenario>, path = "/launch") {
  // Storage starts empty once per page; a reload keeps it, as a real reload would.
  await page.addInitScript(value => {
    if (!window.sessionStorage.getItem("fixture-started")) { window.localStorage.clear(); window.sessionStorage.setItem("fixture-started", "1"); }
    (window as unknown as { __combinedScenario: unknown }).__combinedScenario = value;
  }, scenario);
  await page.route("http://fixture.test/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" || url.pathname === "/launch" || url.pathname.startsWith("/portfolio/")) return route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body><main></main></body></html>" });
    if (url.pathname.startsWith("/api/v1/") || url.pathname.startsWith("/cstocks/")) {
      const response = await fetch(new URL(url.pathname + url.search, origin), { method: route.request().method(), headers: { "content-type": "application/json" }, body: route.request().postData() ?? undefined });
      return route.fulfill({ status: response.status, contentType: response.headers.get("content-type") ?? undefined, body: Buffer.from(await response.arrayBuffer()) });
    }
    return route.fulfill({ status: 404, body: "" });
  });
  await page.goto("http://fixture.test" + path);
  await mount(page);
}
async function mount(page: Page) {
  await page.addStyleTag({ content: css.css });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
}
const setScenario = (page: Page, patch: Partial<FixtureScenario>) => page.evaluate(value => {
  const target = window as unknown as { __combinedScenario: Record<string, unknown> };
  target.__combinedScenario = { ...target.__combinedScenario, ...value };
  window.dispatchEvent(new Event("combined:scenario"));
}, patch);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const results: string[] = [];
try {
  for (const viewport of [{ width: 1440, height: 900, tag: "d" }, { width: 390, height: 844, tag: "m" }]) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(30000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const shot = async (name: string) => {
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${output}/${viewport.tag}-${name}.png`, fullPage: true });
      await writeFile(`${output}/${viewport.tag}-${name}.txt`, await page.locator("body").innerText());
    };
    const next = page.getByRole("button", { name: /^Next: / });
    await open(page, {});
    try {

    // Step 1 — Identity: both identities from the naming policy; artwork through the port's adapter.
    await page.locator("#fusion-create-name").waitFor();
    await expect(page.getByRole("navigation", { name: /steps/i }).getByRole("button")).toHaveText([/01\s*Identity/, /02\s*Basket/, /03\s*Fee/, /04\s*Review/]);
    await expect(next).toBeDisabled();
    // A new form marks required fields without opening full of errors.
    await expect(page.getByText("Enter a name.")).toHaveCount(0);
    await shot("10-identity-empty");
    await page.locator("#fusion-create-name").fill("Robot");
    await expect(page.locator("#fusion-create-symbol")).toHaveValue("ROBOT");
    await page.locator("#combined-launch-image").setInputFiles({ name: "robot.png", mimeType: "image/png", buffer: png });
    await expect(page.locator("#launch-identity li").filter({ hasText: "Portfolio shares" })).toContainText("fROBOT");
    await expect(next).toBeEnabled();
    await shot("11-identity");
    results.push(`${viewport.tag}: identity derives ROBOT/fROBOT, requires artwork`);

    // Step 2 — Basket: Stocks and Selected only, pinned community token, eligibility, quote, funding.
    await next.click();
    const picker = page.locator("#launch-assets");
    await expect(picker.getByRole("group", { name: "Basket" }).getByRole("button")).toHaveText([/Stocks/, /Selected/]);
    const rows = picker.locator("tbody [data-row-key]");
    await expect(rows.first()).toBeVisible({ timeout: 60000 });
    await expect(picker.getByText("1 / 10")).toBeVisible();
    // The list only renders the rows in view, so find each stock by search.
    const toggleStock = async (symbol: string) => {
      const search = picker.getByRole("searchbox").or(picker.getByRole("textbox")).first();
      await search.fill(symbol);
      await rows.getByText(symbol, { exact: true }).first().click();
      await search.fill("");
    };
    await toggleStock("NVDAc");
    await toggleStock("AAPLc");
    await expect(picker.getByText("3 / 10")).toBeVisible();
    await expect(page.locator("[data-fusion-pinned]")).toContainText("ROBOT");
    await expect(page.locator("[data-fusion-pinned]")).toContainText("10%");
    await expect(page.locator("#launch-quote select")).toHaveValue(stocks.find(s => s.symbol === "NVDAc")!.address.toLowerCase());
    await expect(next).toBeDisabled();
    await page.getByRole("button", { name: /^Spread/ }).click();
    await expect(next).toBeEnabled();
    await shot("20-basket");
    // A stock that cannot quote leaves a single read-only candidate.
    await setScenario(page, { nonQuote: ["NVDAc"] });
    await expect(page.locator("#launch-quote")).toContainText("AAPLc quotes the ROBOT market");
    await setScenario(page, { nonQuote: [] });
    // The wizard set that quote, so it returns to the policy suggestion when NVDAc qualifies again.
    await expect(page.locator("#launch-quote select")).toHaveValue(stocks.find(s => s.symbol === "NVDAc")!.address.toLowerCase());
    results.push(`${viewport.tag}: basket offers Stocks/Selected, pins ROBOT at 10%, suggests NVDAc, single candidate is read-only`);
    // Removing the chosen quote with several candidates left requires a new choice.
    await toggleStock("TSLAc");
    await page.getByRole("slider", { name: "NVDAc", exact: true }).press("Home");
    // Only the freed 45%: more would come out of AAPLc.
    const tesla = page.getByRole("textbox", { name: "TSLAc %", exact: true });
    await tesla.fill("45");
    await tesla.press("Enter");
    await page.locator("#launch-weights").getByRole("button", { name: "Remove asset: NVDAc" }).click();
    await expect(page.getByText("Choose a market quote again. The previous one is no longer in the basket or can no longer quote.")).toBeVisible();
    await expect(next).toBeDisabled();
    await shot("21-basket-reselect");
    await page.locator("#launch-quote select").selectOption({ label: "AAPLc" });
    await expect(next).toBeEnabled();
    // An unavailable stock shows its concise reason and blocks Next.
    await setScenario(page, { unavailable: ["TSLAc"] });
    await expect(page.getByText("TSLAc cannot be transferred to the portfolio vault from this region.")).toBeVisible();
    await expect(next).toBeDisabled();
    await shot("22-basket-unavailable");
    await toggleStock("TSLAc");
    await setScenario(page, { unavailable: [] });
    await page.getByRole("button", { name: /^Spread/ }).click();
    await expect(next).toBeEnabled();
    results.push(`${viewport.tag}: removed quote requires a new choice; unavailable stock blocks Next with its reason`);

    // Back/Next keep every input; a reload restores the stored draft, including the user's quote.
    await page.getByRole("button", { name: "Back to Identity" }).click();
    await expect(page.locator("#fusion-create-name")).toHaveValue("Robot");
    await next.click();
    await expect(page.getByRole("slider", { name: "AAPLc", exact: true })).toHaveValue("9000");
    await page.reload();
    await mount(page);
    await expect(page.locator("#fusion-create-name")).toHaveValue("Robot");
    await expect(page.locator("#fusion-create-symbol")).toHaveValue("ROBOT");
    await next.click();
    await expect(page.getByRole("slider", { name: "AAPLc", exact: true })).toHaveValue("9000");
    await expect(page.locator("#launch-quote")).toContainText("AAPLc quotes the ROBOT market");
    results.push(`${viewport.tag}: Back/Next and reload preserve the draft`);

    // Step 3 — Fee: policy presets, custom bound, illustrative split from the policy.
    await next.click();
    await expect(page.getByRole("button", { name: "2%" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("0.50 USD equivalent")).toBeVisible();
    await expect(page.getByText("1.50 USD equivalent")).toBeVisible();
    await shot("30-fee");
    await page.getByRole("button", { name: "Custom" }).click();
    await page.locator("#combined-fee").fill("12");
    await expect(page.getByText("Choose a fee between 1% and 10%.").first()).toBeVisible();
    await expect(next).toBeDisabled();
    await shot("31-fee-invalid");
    await page.getByRole("button", { name: "3%" }).click();
    await expect(next).toBeEnabled();
    results.push(`${viewport.tag}: fee presets, custom bound and policy split`);

    // Step 4 — Review: prepared launch only; approval, invalidation, launch, verified navigation.
    await next.click();
    const cta = page.locator("[data-fusion-split] button[data-fusion-mega]");
    await expect(cta).toHaveText(/Prepare review/);
    await expect(page.getByText("Estimated backing")).toHaveCount(0);
    await shot("40-review-ready");
    await cta.click();
    await expect(cta).toHaveText(/Approve USDC/);
    await expect(page.getByText("Estimated backing")).toBeVisible();
    await shot("41-review-prepared");
    await cta.click();
    await expect(cta).toHaveText(/Launch portfolio/);
    await page.getByText("Advanced settings").click();
    await page.locator("#combined-slippage").fill("2");
    await expect(page.getByText("The launch changed after this review. Refresh it before launching.")).toBeVisible();
    await expect(cta).toHaveText(/Refresh review/);
    await shot("42-review-stale");
    await cta.click();
    await cta.click();
    await expect(cta).toHaveText(/Launch portfolio/);
    assert.equal(await page.evaluate(() => (window as unknown as { __walletPrompts?: number }).__walletPrompts ?? 0), 0, "no automatic wallet prompt");
    await cta.click();
    await page.waitForURL(/\/portfolio\/0x00000000000000000000000000000000000f0b07$/, { timeout: 10000 });
    results.push(`${viewport.tag}: review requires preparation, approval, invalidates on change, opens verified F`);

    // Combined detail: F overview, holdings with roles, actions beside them, linked market and rewards.
    const detail = page.locator("[data-combined-detail=open]");
    await expect(detail.getByRole("heading", { name: "fROBOT", level: 2 })).toBeVisible();
    // The skin uppercases headings; the share symbol must keep its case.
    assert.equal(await detail.getByRole("heading", { level: 2 }).evaluate(element => getComputedStyle(element).textTransform), "none");
    await expect(detail.locator("#combined-holdings-title").locator("..")).toContainText("ROBOT· Community token");
    await expect(detail.locator("#combined-holdings-title").locator("..")).toContainText("NVDAc· Market quote");
    await expect(detail.getByRole("heading", { name: "ROBOT market" })).toBeVisible();
    await expect(detail.getByText("Holding ROBOT gives no claim on the basket.", { exact: false })).toBeVisible();
    const act = detail.locator("section[aria-label] button[aria-busy], section[aria-label] .justify-end button");
    await expect(act).toHaveText(/Review quote/);
    await shot("60-detail");
    await act.click();
    await expect(act).toHaveText(/Approve USDC/);
    await act.click();
    await expect(act).toHaveText(/Confirm deposit/);
    await shot("61-detail-deposit-quote");
    await act.click();
    await expect(detail.getByText("Confirmed. Balances update with the next read.")).toBeVisible({ timeout: 10000 });
    await detail.getByRole("button", { name: "Redeem", exact: true }).click();
    await expect(detail.getByRole("button", { name: "Basket assets" })).toHaveAttribute("aria-pressed", "true");
    // Presets are exact shares of the balance; Max is the whole balance.
    await expect(detail.getByRole("button", { name: "Max" })).toHaveAttribute("aria-pressed", "true");
    await detail.getByRole("button", { name: "50%" }).click();
    await expect(detail.locator("#combined-detail-shares")).toHaveValue("49.25");
    await act.click();
    await expect(act).toHaveText(/Confirm redemption/);
    await expect(detail.getByText("Swap fees")).toHaveCount(0);
    await shot("62-detail-redeem-in-kind");
    results.push(`${viewport.tag}: detail shows F, roles, linked market; deposit approves then confirms; redeem defaults to in-kind`);

    // Browser Back after a verified launch returns to an empty wizard, never to a draft that could be launched again.
    await page.goBack();
    await page.waitForURL(/\/launch$/);
    await expect(page.locator("#fusion-create-name")).toHaveValue("");
    await expect(page.getByRole("button", { name: /^Next: / })).toBeDisabled();
    await page.goForward();
    await expect(page.locator("[data-combined-detail=open]")).toBeVisible();
    results.push(`${viewport.tag}: Back after launch shows a cleared wizard; Forward returns to F`);

    } catch (error) {
      await page.screenshot({ path: `${output}/${viewport.tag}-FAILED.png`, fullPage: true });
      await writeFile(`${output}/${viewport.tag}-FAILED.txt`, await page.locator("body").innerText());
      throw error;
    }

    // Wallet, pending-receipt, rejected-signature, upload and policy states, each on a fresh page.
    const statePage = async (scenario: Partial<FixtureScenario>) => {
      const p = await browser.newPage({ viewport });
      p.setDefaultTimeout(30000);
      p.on("pageerror", error => errors.push(error.message));
      await open(p, scenario);
      await p.locator("#fusion-create-name").waitFor();
      return p;
    };
    const capture = async (p: Page, name: string) => {
      await p.waitForTimeout(600);
      await p.screenshot({ path: `${output}/${viewport.tag}-${name}.png`, fullPage: true });
      await writeFile(`${output}/${viewport.tag}-${name}.txt`, await p.locator("body").innerText());
    };
    const toReview = async (p: Page) => {
      const forward = p.getByRole("button", { name: /^Next: / });
      await p.locator("#fusion-create-name").fill("Robot");
      await p.locator("#combined-launch-image").setInputFiles({ name: "robot.png", mimeType: "image/png", buffer: png });
      await forward.click();
      const list = p.locator("#launch-assets tbody [data-row-key]");
      await expect(list.first()).toBeVisible({ timeout: 60000 });
      const search = p.locator("#launch-assets");
      await search.getByRole("searchbox").or(search.getByRole("textbox")).first().fill("NVDAc");
      await list.getByText("NVDAc", { exact: true }).first().click();
      await p.getByRole("button", { name: /^Spread/ }).click();
      await expect(p.locator("#launch-quote")).toContainText("NVDAc quotes the ROBOT market");
      await forward.click();
      await forward.click();
      return p.locator("[data-fusion-split] button[data-fusion-mega]");
    };
    const prompts = (p: Page) => p.evaluate(() => (window as unknown as { __walletPrompts?: number }).__walletPrompts ?? 0);

    let p = await statePage({ wallet: "disconnected" });
    let action = await toReview(p);
    await expect(action).toHaveText(/Connect wallet/);
    assert.equal(await prompts(p), 0, "the review never opens the wallet by itself");
    await capture(p, "50-review-connect");
    await action.click();
    assert.equal(await prompts(p), 1);
    await setScenario(p, { wallet: "wrong-network" });
    await expect(action).toHaveText(/Switch network/);
    await p.close();

    p = await statePage({ outcome: "pending", approval: false });
    action = await toReview(p);
    await action.click();
    await expect(action).toHaveText(/Launch portfolio/);
    await action.click();
    await expect(p.getByText("Your launch was submitted but its receipt could not be read yet.", { exact: false })).toBeVisible({ timeout: 10000 });
    await expect(action).toHaveText(/Check launch status/);
    await capture(p, "51-review-pending");
    await action.click();
    // A launch recovered by a status check waits for the user instead of navigating.
    await expect(action).toHaveText(/Open portfolio/);
    assert.match(p.url(), /\/launch$/);
    await action.click();
    await p.waitForURL(/\/portfolio\/0x00000000000000000000000000000000000f0b07$/);
    await p.close();

    p = await statePage({ outcome: "rejected", approval: false });
    action = await toReview(p);
    await action.click();
    await action.click();
    await expect(p.getByText("You rejected the launch signature. Your draft is unchanged.")).toBeVisible({ timeout: 10000 });
    await expect(action).toHaveText(/Prepare review/);
    await capture(p, "52-review-rejected");
    await p.close();

    p = await statePage({ upload: "unavailable" });
    await expect(p.getByText("Image publishing is unavailable:", { exact: false }).first()).toBeVisible();
    await expect(p.locator("#combined-image-url")).toHaveCount(0);
    await p.locator("#fusion-create-name").fill("Robot");
    await expect(p.getByRole("button", { name: /^Next: / })).toBeDisabled();
    await expect(p.getByText("Enter a name.")).toHaveCount(0);
    await capture(p, "53-identity-upload-unavailable");
    await p.close();

    p = await statePage({ policy: "unavailable" });
    await p.locator("#fusion-create-name").fill("Robot");
    await expect(p.getByText("The combined launch policy for this deployment could not be verified.")).toBeVisible();
    await expect(p.getByRole("button", { name: /^Next: / })).toBeDisabled();
    await capture(p, "54-policy-unavailable");
    await p.close();
    p = await browser.newPage({ viewport });
    p.on("pageerror", error => errors.push(error.message));
    await open(p, { detail: "closed" }, "/portfolio/0x00000000000000000000000000000000000f0b07");
    await expect(p.locator("[data-combined-detail=closed]")).toBeVisible();
    await expect(p.getByText("All shares were redeemed. This portfolio is closed.")).toBeVisible();
    await expect(p.getByRole("button", { name: "Deposit", exact: true })).toHaveCount(0);
    await capture(p, "63-detail-closed");
    await p.close();

    p = await browser.newPage({ viewport });
    p.on("pageerror", error => errors.push(error.message));
    await open(p, { detail: "partial" }, "/portfolio/0x00000000000000000000000000000000000f0b07");
    await expect(p.getByText("Partial · excludes AAPLc").first()).toBeVisible();
    await p.getByRole("button", { name: "Redeem", exact: true }).click();
    await expect(p.getByRole("button", { name: "USDC", exact: true })).toBeDisabled();
    await expect(p.getByText("USDC is unavailable: No USDC route for AAPLc right now.")).toBeVisible();
    await capture(p, "64-detail-partial");
    await p.close();

    p = await browser.newPage({ viewport });
    p.on("pageerror", error => errors.push(error.message));
    await open(p, { detail: "no-rewards", wallet: "disconnected" }, "/portfolio/0x00000000000000000000000000000000000f0b07");
    await expect(p.getByText("Connect a wallet to see")).toBeVisible();
    await expect(p.getByText("Reward observations aren't available for this deployment.")).toBeVisible();
    await expect(p.locator("[data-combined-detail] .justify-end button")).toHaveText(/Connect wallet/);
    assert.equal(await prompts(p), 0);
    await capture(p, "65-detail-disconnected");
    await p.close();
    results.push(`${viewport.tag}: detail closed, partial valuation with blocked USDC redeem, disconnected without rewards`);
    results.push(`${viewport.tag}: connect/switch on click only; pending receipt → check status → open; rejected signature; upload and policy unavailable`);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(results.map(line => `PASS ${line}`).join("\n"));
} finally {
  await browser.close();
}

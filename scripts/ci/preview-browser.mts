import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { chromium, expect, type BrowserContext, type Page } from "@playwright/test";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { PREVIEW_CSP, previewFontStylesheet, previewRequestAllowed, staticFilePath, type PreviewError } from "./preview-policy.mjs";

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2",
};

const STEP_TIMEOUT_MS = 15_000;
const LAUNCH_TABS = ["All", "Trending", "Clanker", "Stocks", "Fusion"];

/** Every path a visitor can take: scroll the markets, quick buy, buy and sell from a market, then launch a
 * vault of two tokens and open it. The sample market answers everything inside the page. */
async function walkPreview(page: Page, viewport: PreviewError["viewport"], evidence: string, enter: (stage: string) => void): Promise<Result<void, PreviewError>> {
  let stage = "";
  const begin = (name: string) => { stage = name; enter(name); };
  const failed = (code: string) => err({ code, stage, viewport });
  const capture = (name: string) => page.screenshot({ path: join(evidence, `${viewport}-${name}.png`), fullPage: true });
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
  const markets = page.locator("#markets"), rows = markets.locator("[data-row-key]");

  begin("sample-markets");
  await page.locator("[data-fusion-root] nav:visible").first().waitFor({ state: "visible", timeout: 30_000 });
  await page.getByText(/^Preview with sample tokens and a sample wallet\./).waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await rows.first().waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await capture("markets");
  if (await page.getByRole("button", { name: /load (more|earlier)|show more/i }).count()) return failed("PREVIEW_PAGING_BUTTON_PRESENT");

  begin("quick-buy");
  await markets.locator("button[data-fusion-qb]:visible").first().click();
  await page.getByRole("dialog", { name: "Quick Buy review" }).getByRole("button", { name: "Confirm buy", exact: true }).click();
  const alerts = page.getByRole("region", { name: "Transaction alerts" });
  await alerts.getByText(/· Confirmed$/).nth(1).waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  const dismiss = alerts.getByRole("button", { name: "Dismiss transaction alert" });
  while (await dismiss.count()) await dismiss.first().click();

  begin("infinite-scroll");
  const extent = markets.getByRole("navigation", { name: "Rows", exact: true });
  const complete = async () => /–(\d+) · of \1$/.test((await extent.innerText()).trim());
  for (let step = 0; step < 60 && !await complete(); step++) {
    await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
    await page.waitForTimeout(100);
  }
  if (!await complete()) return failed("PREVIEW_SCROLL_INCOMPLETE");
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));

  begin("market-buy");
  await markets.getByRole("textbox").first().fill("GRAD7");
  await button("Open GRAD7").click();
  await page.waitForURL(/\/portfolio\/0x[a-fA-F0-9]{40}/, { timeout: STEP_TIMEOUT_MS });
  await page.getByRole("heading", { name: "GRAD7" }).first().waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  const confirmed = page.getByText(/^Confirmed 0x[a-f0-9]{64}$/);
  await button("Review quote").click();
  await button("Confirm buy").click();
  await confirmed.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

  begin("market-sell");
  await button("Sell to USDC").click();
  await page.getByLabel("Shares to sell", { exact: true }).fill("25");
  await button("Review quote").click();
  await button("Confirm sale").click();
  await confirmed.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await capture("market");

  begin("launch-tabs");
  const launch = await page.goto(new URL("/launch", page.url()).href, { waitUntil: "networkidle", timeout: 30_000 });
  if (!launch?.ok()) return failed("PREVIEW_LAUNCH_UNAVAILABLE");
  await page.locator("#fusion-create-name").fill("Preview walk");
  await page.locator("#fusion-create-symbol").fill("WALK");
  await button(/^02 /).click();
  const picker = page.locator("#launch-assets");
  for (const tab of LAUNCH_TABS) {
    await picker.getByRole("button", { name: tab, exact: true }).click();
    await picker.locator("tbody tr[data-row-key]").first().waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    // One token from the Clanker tab and one stock.
    if (tab === "Clanker" || tab === "Stocks") await picker.locator("tbody tr[data-row-key]").first().click();
  }
  // Untouched baskets split the full allocation evenly as assets are added.
  const weights = page.getByRole("slider");
  await expect(weights).toHaveCount(2);
  for (const weight of await weights.all()) await expect(weight).toHaveValue("5000");
  await expect(button("Split evenly")).toBeDisabled();
  await capture("launch-basket");

  begin("launch-review");
  await button(/^04 /).click();
  await button("Launch portfolio").click();
  await page.waitForURL(/\/portfolio\/0x[a-fA-F0-9]{40}/, { timeout: STEP_TIMEOUT_MS });
  await page.getByRole("heading", { name: "WALK" }).first().waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await capture("launched");

  begin("launched-listed");
  await button("Markets").first().click();
  await button("Open WALK").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  return ok(undefined);
}

async function inspectViewport(context: BrowserContext, origin: string, viewport: "desktop" | "mobile", evidence: string): Promise<Result<void, PreviewError>> {
  const counts = { applicationRequests: 0, walletRequests: 0, pageErrors: 0, consoleErrors: 0, failedAssets: 0, stubbedFontStylesheets: 0 };
  const diagnostics: Array<{ kind: string; message: string }> = [];
  const record = (kind: string, message: string) => {
    if (diagnostics.length < 10) diagnostics.push({ kind, message: message.replace(/https?:\/\/\S+/g, "[url]").replace(/[\r\n\t]+/g, " ").slice(0, 500) });
  };
  let passed = false;
  let stage = "routing";
  await context.exposeBinding("fusionPreviewWalletAttempt", () => { counts.walletRequests += 1; });
  // Literal browser source avoids capturing tsx's Node-side function-name helper.
  await context.addInitScript({ content: `(() => {
    const request = async () => {
      const report = Reflect.get(globalThis, "fusionPreviewWalletAttempt");
      if (typeof report === "function") await report();
      throw new Error("Preview must never request a wallet provider.");
    };
    Object.defineProperty(window, "ethereum", { configurable: false, value: Object.freeze({ request }) });
  })();` });
  await context.route("**/*", async route => {
    const request = route.request();
    if (previewFontStylesheet(request.url(), request.method(), request.resourceType())) {
      counts.stubbedFontStylesheets += 1;
      await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: "" });
      return;
    }
    if (!previewRequestAllowed(origin, request.url(), request.method(), request.resourceType())) {
      counts.applicationRequests += 1;
      record("blocked-request", `${request.method()} ${request.resourceType()}`);
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
  await context.routeWebSocket("**/*", socket => {
    counts.applicationRequests += 1;
    socket.close({ code: 1008, reason: "Preview has no application services" });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_TIMEOUT_MS);
  page.on("pageerror", error => { counts.pageErrors += 1; record("pageerror", error.message); });
  page.on("console", message => {
    if (message.type() !== "error") return;
    try { if (new URL(message.location().url).pathname === "/favicon.ico") return; } catch { /* No URL for this browser diagnostic. */ }
    counts.consoleErrors += 1;
    record("console-error", message.text());
  });
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.origin === origin && url.pathname !== "/favicon.ico" && response.status() >= 400) counts.failedAssets += 1;
  });
  try {
    stage = "navigation";
    const navigation = await page.goto(origin, { waitUntil: "networkidle", timeout: 45_000 });
    if (!navigation?.ok()) return err({ code: "PREVIEW_NAVIGATION_FAILED", stage, viewport });
    const walk = await walkPreview(page, viewport, evidence, name => { stage = name; });
    if (walk.kind === "error") return walk;
    stage = "no-application-services";
    if (counts.applicationRequests || counts.walletRequests || counts.pageErrors || counts.consoleErrors || counts.failedAssets)
      return err({ code: "PREVIEW_BROWSER_CONTRACT_FAILED", stage, viewport,
        count: counts.applicationRequests + counts.walletRequests + counts.pageErrors + counts.consoleErrors + counts.failedAssets });
    console.log(JSON.stringify({ check: "preview-browser", viewport, status: "passed", ...counts }));
    passed = true;
    return ok(undefined);
  } catch (error) {
    record("probe", error instanceof Error ? error.message : "Unknown browser probe failure");
    return err({ code: "PREVIEW_BROWSER_PROBE_FAILED", stage, viewport });
  } finally {
    if (!passed) {
      const failure = { check: "preview-browser", viewport, status: "failed", stage, ...counts, diagnostics };
      console.error(JSON.stringify(failure));
      try {
        await writeFile(join(evidence, `${viewport}-failure.json`), JSON.stringify(failure, null, 2) + "\n");
        await page.screenshot({ path: join(evidence, `${viewport}-failure.png`), fullPage: true, timeout: 5_000 });
      } catch { console.error(JSON.stringify({ check: "preview-browser-evidence", code: "PREVIEW_FAILURE_EVIDENCE_INCOMPLETE", viewport })); }
    }
    await page.close();
  }
}

/** Browser execution belongs to the unprivileged build job, before any vendor credential is available. */
export async function smokePreviewStatic(directory: string, evidence: string): Promise<Result<void, PreviewError>> {
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader("Content-Security-Policy", PREVIEW_CSP);
      response.setHeader("X-Content-Type-Options", "nosniff");
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const filename = /^\/(?:launch|portfolio(?:\/.*)?)?$/.test(url.pathname) ? "index.html" : decodeURIComponent(url.pathname.slice(1));
      const path = staticFilePath(filename);
      if (request.method !== "GET" || path.kind === "error") { response.writeHead(404).end(); return; }
      try {
        const bytes = await readFile(join(directory, path.value));
        response.setHeader("Content-Type", contentTypes[extname(path.value)] ?? "application/octet-stream");
        response.writeHead(200).end(bytes);
      } catch { response.writeHead(404).end(); }
    })().catch(() => { response.writeHead(500).end(); });
  });
  try {
    await mkdir(evidence, { recursive: true });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
    const address = server.address();
    if (!address || typeof address === "string") return err({ code: "PREVIEW_SERVER_ADDRESS_INVALID" });
    const browser = await chromium.launch({ headless: true });
    try {
      const results = await Promise.all((["desktop", "mobile"] as const).map(async viewport => {
        const context = await browser.newContext({ viewport: viewport === "desktop" ? { width: 1440, height: 900 } : { width: 390, height: 844 },
          isMobile: viewport === "mobile", hasTouch: viewport === "mobile", serviceWorkers: "block" });
        try { return await inspectViewport(context, `http://127.0.0.1:${address.port}`, viewport, evidence); }
        finally { await context.close(); }
      }));
      const failure = results.find(result => result.kind === "error");
      if (failure) return failure;
      return ok(undefined);
    } finally { await browser.close(); }
  } catch { return err({ code: "PREVIEW_BROWSER_INFRASTRUCTURE_FAILED" }); }
  finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

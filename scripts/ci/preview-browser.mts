import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { chromium, type BrowserContext } from "@playwright/test";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { PREVIEW_CSP, previewFontStylesheet, previewRequestAllowed, staticFilePath, type PreviewError } from "./preview-policy.mjs";

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2",
};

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
    stage = "fixture-shell";
    await page.locator("[data-fusion-root] nav:visible").first().waitFor({ state: "visible", timeout: 30_000 });
    stage = "fixture-readonly-notice";
    await page.getByText("Preview uses sample data. Wallet connections and transactions are disabled.", { exact: true })
      .first().waitFor({ state: "visible", timeout: 15_000 });
    stage = "fixture-markets";
    await page.locator("#markets").getByText("GRAD7", { exact: true }).first().waitFor({ state: "visible", timeout: 15_000 });
    stage = "readonly-wallet";
    const wallet = page.locator("nav:visible").getByRole("button", { name: /^(?:connect wallet|wallet)$/i });
    if (await wallet.count() < 1) return err({ code: "PREVIEW_WALLET_CONTROL_MISSING", stage, viewport });
    for (const control of await wallet.all()) {
      if (!await control.isDisabled()) return err({ code: "PREVIEW_WALLET_CONTROL_ENABLED", stage, viewport });
    }
    await page.screenshot({ path: join(evidence, `${viewport}-fixture-markets.png`), fullPage: true });
    stage = "readonly-wallet-scopes";
    const scopes = page.locator("#markets").getByRole("group", { name: "Show", exact: true });
    for (const scope of [
      { tab: "Favorites", heading: "Your favorites follow your wallet", action: "Connect wallet to see favorites" },
      { tab: "My holdings", heading: "Connect to see your holdings", action: "Connect wallet to see holdings" },
    ]) {
      await scopes.getByRole("button", { name: scope.tab, exact: true }).click();
      await page.locator("#markets").getByRole("heading", { name: scope.heading, exact: true })
        .waitFor({ state: "visible", timeout: 15_000 });
      const connect = page.locator("#markets").getByRole("button", { name: scope.action, exact: true });
      if (!await connect.isDisabled()) return err({ code: "PREVIEW_GUEST_WALLET_CONTROL_ENABLED", stage, viewport });
    }
    await scopes.getByRole("button", { name: "All", exact: true }).click();
    await page.locator("#markets").getByText("GRAD7", { exact: true }).first().waitFor({ state: "visible", timeout: 15_000 });
    stage = "fixture-detail";
    await page.locator("#markets").getByRole("button", { name: "Open GRAD7", exact: true }).click();
    await page.waitForURL(/\/portfolio\/0x[a-fA-F0-9]{40}/, { timeout: 15_000 });
    await page.getByRole("heading", { name: /GRAD7/ }).first().waitFor({ state: "visible", timeout: 15_000 });
    stage = "readonly-transactions";
    // Tab labels such as Buy/Sell are navigation, so inspect the disconnected
    // wallet CTAs and marked submission controls rather than those tab labels.
    const writes = page.locator('button[data-fusion-mega]').or(page.getByRole("button", { name: /^connect wallet$/i }));
    for (const control of await writes.all()) {
      if (await control.isVisible() && !await control.isDisabled())
        return err({ code: "PREVIEW_TRANSACTION_CONTROL_ENABLED", stage, viewport });
    }
    await page.screenshot({ path: join(evidence, `${viewport}-fixture-detail.png`), fullPage: true });
    stage = "readonly-launch-deep-link";
    const launch = await page.goto(new URL("/launch", origin).href, { waitUntil: "networkidle", timeout: 30_000 });
    if (!launch?.ok()) return err({ code: "PREVIEW_LAUNCH_NOTICE_UNAVAILABLE", stage, viewport });
    await page.getByText("Preview uses sample data. Wallet connections and transactions are disabled.", { exact: true })
      .first().waitFor({ state: "visible", timeout: 15_000 });
    if (await page.locator("#fusion-create-name").count() > 0)
      return err({ code: "PREVIEW_SERVICE_DEPENDENT_LAUNCH_MOUNTED", stage, viewport });
    await page.screenshot({ path: join(evidence, `${viewport}-readonly-launch.png`), fullPage: true });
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
      for (const viewport of ["desktop", "mobile"] as const) {
        const context = await browser.newContext({ viewport: viewport === "desktop" ? { width: 1440, height: 900 } : { width: 390, height: 844 },
          isMobile: viewport === "mobile", hasTouch: viewport === "mobile", serviceWorkers: "block" });
        try {
          const result = await inspectViewport(context, `http://127.0.0.1:${address.port}`, viewport, evidence);
          if (result.kind === "error") return result;
        } finally { await context.close(); }
      }
      return ok(undefined);
    } finally { await browser.close(); }
  } catch { return err({ code: "PREVIEW_BROWSER_INFRASTRUCTURE_FAILED" }); }
  finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

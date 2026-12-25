/** Run with node --import ./scripts/register.mjs tests/browser/asset-discovery.browser.mts.
 * Two isolated browser contexts use the real client, proxy, catalog server and wall-clock TTLs.
 * Only the registry and external providers are fixtures. This measures browser discovery, not chain inclusion. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { chromium, type Page } from "@playwright/test";
import { build } from "esbuild";
import { none, ok, type AssetRow } from "@fusion/catalog-contracts";
import { createAssetCollection } from "../../backend/src/assets/collection.js";
import { projectFusion } from "../../backend/src/assets/fusion.js";
import { createAssetLoadHandler } from "../../backend/src/assets/http.js";
import { createAssetLoadService } from "../../backend/src/assets/load.js";
import { createAssetLoadServiceV2 } from "../../backend/src/assets/loadV2.js";
import { createCatalogServer } from "../../backend/src/http/server.js";
import { createAssetLoadProxy } from "../../frontend/src/fusion/catalog/load-proxy.js";
import { backendSettings, basePin } from "../helpers/backend-settings.mts";
import { localSettings } from "../helpers/frontend-settings.mts";
import { silentLogger } from "../helpers/log.mts";
import { frontend } from "../helpers/paths.cts";

const fixture = { deploymentId: "synthetic-base", chainId: 8453, execution: { kind: "source-chain" } } as const;
function portfolio(index: number) {
  return projectFusion({
    ...fixture, address: "0x" + index.toString(16).padStart(40, "0"), name: "Portfolio " + index, symbol: "P" + index,
    creator: "0x" + "a".repeat(40), supply: 10n ** 18n, backing: { amount: 1_000_000n, valued: 1, total: 1 },
    block: { number: index, hash: "0x" + index.toString(16).padStart(64, "0"), timestamp: Math.floor(Date.now() / 1000) },
    fetchedAtMs: Date.now(),
  });
}
const rows: AssetRow[] = [portfolio(1)];
async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const info = server.address();
  assert.ok(info && typeof info !== "string");
  return "http://127.0.0.1:" + info.port;
}
async function stop(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
async function launchCatalog() {
  const read = createAssetCollection([{
    ...fixture, fusion: async () => ok({
      rows: [...rows], execution: fixture.execution, enumeration: "complete" as const, fetchedAtMs: Date.now(),
    }),
  }], async () => ok({ rows: [], next: none(), fetchedAtMs: Date.now() }), { logger: silentLogger });
  const load = createAssetLoadHandler({ mode: "load", v1: createAssetLoadService(read), v2: createAssetLoadServiceV2(read, { logger: silentLogger }) });
  const server = createCatalogServer(backendSettings(), basePin, silentLogger, { load });
  return { server, origin: await listen(server) };
}

const bundle = await build({
  stdin: { resolveDir: frontend, contents: `
    import { createAssetClient } from "./src/fusion/assets/client";
    import { createAssetCatalog } from "./src/fusion/assets/catalog";
    import { assetDestinationQuery } from "@fusion/catalog-contracts";
    const scope = { deploymentId: "synthetic-base", chainId: 8453 };
    const catalog = createAssetCatalog(scope, createAssetClient());
    const query = assetDestinationQuery(scope, "discover");
    const current = () => catalog.getSnapshot(query);
    function observe() {
      const state = current();
      document.body.dataset.state = state.state.status;
      document.body.dataset.count = state.pages.flatMap(page => page.rows).length;
      if (state.snapshot.kind === "some") {
        document.body.dataset.snapshot = state.snapshot.value.snapshotId;
        if (state.snapshot.value.sources.some(source => source.status !== "healthy")) document.body.dataset.degraded = "true";
      }
      if (state.refreshAvailable && !document.body.dataset.offered) document.body.dataset.offered = Date.now();
      if (!state.refreshAvailable) delete document.body.dataset.offered;
    }
    catalog.subscribe(query, observe);
    window.addEventListener("accept-offer", () => current().refresh());
    observe();
  ` },
  platform: "browser", format: "iife", bundle: true, write: false,
});
let backend = await launchCatalog();
const proxy = createAssetLoadProxy((url, init) => fetch(new URL(new URL(String(url)).pathname, backend.origin), init),
  "/api/v1/load", localSettings);
let failures = 0;
const web = createServer(async (req, res) => {
  if (req.url === "/api/v1/load") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const result = await proxy(new Request("http://web/api/v1/load", { method: "POST", body: Buffer.concat(chunks) }));
    if (result.status !== 200 && result.status !== 409) failures++;
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(await result.text());
    return;
  }
  res.writeHead(200, { "content-type": req.url === "/check.js" ? "text/javascript" : "text/html" });
  res.end(req.url === "/check.js" ? bundle.outputFiles[0].text : "<!doctype html><body><script src='/check.js'></script>");
});
const webUrl = await listen(web);
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE,
  args: ["--no-proxy-server"] });
const errors: string[] = [];
async function loadPage() {
  const page = await browser.newPage();
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(webUrl);
  await ready(page, 1);
  return page;
}
async function ready(page: Page, count: number) {
  await page.locator('body[data-state="ready"][data-count="' + count + '"]:not([data-offered])').waitFor({ state: "attached" });
}
const samples: number[] = [];
try {
  const [first, second] = await Promise.all([loadPage(), loadPage()]);
  await first.evaluate(() => {
    // Playwright runs both pages as visible. Simulate hiding the original tab until the last observation.
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  for (const launch of [2, 3, 4]) {
    const registration = portfolio(launch);
    const insertedAt = Date.now();
    rows.push(registration);
    const offer = second.locator('body[data-offered]');
    await offer.waitFor({ state: "attached", timeout: 35_000 });
    samples.push(Number(await offer.getAttribute("data-offered")) - insertedAt);
    assert.equal(await offer.getAttribute("data-count"), String(launch - 1));
    assert.equal(await first.locator("body").getAttribute("data-offered"), null);
    await second.evaluate(() => { window.dispatchEvent(new Event("accept-offer")); });
    await ready(second, launch);
  }
  await first.evaluate(() => {
    Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await first.locator('body[data-offered]').waitFor({ state: "attached" });
  await first.evaluate(() => { window.dispatchEvent(new Event("accept-offer")); });
  await ready(first, rows.length);

  const snapshot = await second.locator("body").getAttribute("data-snapshot");
  await stop(backend.server);
  backend = await launchCatalog();
  await second.evaluate(() => { window.dispatchEvent(new Event("online")); });
  await second.waitForFunction(previous => document.body.dataset.snapshot !== previous, snapshot);
  await ready(second, rows.length);
  const sorted = [...samples].sort((a, b) => a - b);
  const degraded = await Promise.all([first, second].map(page => page.locator("body").getAttribute("data-degraded")));
  const result = { sample: "synthetic registry to second browser offer", samplesMs: samples, n: samples.length,
    medianMs: sorted[1], p95Ms: sorted[2], over30s: samples.filter(ms => ms > 30_000).length,
    httpFailures: failures, degradedBrowsers: degraded.filter(Boolean).length,
    visibleAfterServerRestart: Number(await second.locator("body").getAttribute("data-count")) };
  console.log(JSON.stringify(result));
  assert.deepEqual(errors, []);
  assert.equal(result.httpFailures, 0);
  assert.equal(result.degradedBrowsers, 0);
  assert.equal(result.over30s, 0);
} finally {
  await Promise.all([browser.close(), stop(web), stop(backend.server)]);
}

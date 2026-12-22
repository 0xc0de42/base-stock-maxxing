import { requiredEnv } from "../../scripts/lib/values.cts";
/** Read-only check for the local seeded v5 demo and its earlier deposit registry. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, expect, type Page } from "@playwright/test";
import { Interface, JsonRpcProvider } from "ethers";
import {
  assetDestinationQuery, decodeAssetLoadHttpResponseV2, matchesAssetRequest,
  type AssetLoadRequestV2, type AssetSnapshotV2,
} from "@fusion/catalog-contracts";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { INDEX_FACTORY_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { browserPage } from "../helpers/browser-runtime.cts";
import { recordValue, stringValue } from "../helpers/assert-values.cts";

const origin = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:3000");
const endpoint = new URL(requiredEnv("RPC_URL"));
for (const url of [origin, endpoint]) assert.equal(url.href, `http://127.0.0.1:${url.port}/`);
const app = origin.origin;
const directory = process.env.EVIDENCE_DIR ?? "test-results/clanker-vault/unified";
await mkdir(directory, { recursive: true });
const manifest = parseIndexDeployment(recordValue(await (await fetch(app + "/api/config")).json()).manifest);
assert.equal(manifest.executionVersion, 5);
const earlier = manifest.previousIndexDeployment;
const deployments = [manifest, ...(manifest.previousVaultDeployments ?? []), earlier].filter(entry => entry !== undefined);
const scope = { chainId: 8453 as const, deploymentId: manifest.contracts.factory.toLowerCase() };
const rpc = new JsonRpcProvider(endpoint.href);
const owners = new Map<string, string>();
try {
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  const abi = new Interface(INDEX_FACTORY_ABI);
  const topic = abi.getEvent("PortfolioCreated")?.topicHash;
  assert.ok(topic);
  for (const deployment of deployments) {
    const factory = deployment.contracts.factory.toLowerCase();
    const logs = await rpc.getLogs({ address: factory, fromBlock: deployment.deploymentBlock, topics: [topic] });
    assert.ok(logs.length);
    for (const log of logs) {
      const token = stringValue(abi.parseLog(log)?.args.token).toLowerCase();
      assert(!owners.has(token));
      owners.set(token, factory);
    }
  }
} finally { rpc.destroy(); }

async function loadBatch(request: Extract<AssetLoadRequestV2, { kind: "query" | "continue" }>): Promise<AssetSnapshotV2> {
  const reply = await fetch(app + "/api/v1/load", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request) });
  const decoded = decodeAssetLoadHttpResponseV2({ status: reply.status, body: await reply.json() });
  assert.equal(decoded.kind, "ok");
  assert.equal(decoded.value.status, 200);
  const { body } = decoded.value;
  assert.equal(body.kind, request.kind);
  assert.ok(matchesAssetRequest(request, body));
  return body.snapshot;
}

const query = assetDestinationQuery(scope, "discover");
let batch = await loadBatch({ version: 2, kind: "query", query });
assert.deepEqual(batch.policy, { pageSize: 50, bootstrapPages: 3, lookaheadPages: 3 });
const { pageSize, bootstrapPages, lookaheadPages } = batch.policy;
const expectedPages = Math.ceil(owners.size / pageSize);
const pages = [...batch.pages];
assert.equal(pages.length, Math.min(bootstrapPages, expectedPages));
while (batch.nextCursor.kind === "some") {
  assert.ok(pages.length < expectedPages, "Discovery returned a cursor beyond the registered portfolios");
  batch = await loadBatch({ version: 2, kind: "continue", query, snapshotId: batch.snapshotId,
    cursor: batch.nextCursor.value, count: lookaheadPages });
  assert.equal(batch.pages[0].index, pages.length);
  assert.equal(batch.pages.length, Math.min(lookaheadPages, expectedPages - pages.length));
  pages.push(...batch.pages);
}
const rows = pages.flatMap(page => page.rows);
assert.equal(rows.length, owners.size);
assert.deepEqual(new Set(rows.map(row => row.identity.address.toLowerCase())), new Set(owners.keys()));
for (const row of rows) {
  assert.equal(row.extension.kind, "fusion");
  // A single registry uses the discovery scope. Mixed registries must name the owning factory.
  const factory = row.extension.factory ?? (deployments.length === 1 ? row.capabilities.deploymentId : undefined);
  assert.equal(factory?.toLowerCase(), owners.get(row.identity.address.toLowerCase()));
}

async function checkNews(page: Page) {
  const news = page.getByRole("group", { name: "News updates" });
  const buttons = news.getByRole("button");
  const offset = () => news.evaluate(node => node.scrollLeft);
  const checkStill = async () => {
    const start = await offset();
    await page.waitForTimeout(250);
    assert.equal(await offset(), start);
  };
  await expect(news).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Play|Pause) news$/ })).toHaveCount(0);
  const count = await buttons.count();
  assert(count > 0);
  await expect(buttons.first()).toContainText(rows[0].metadata.symbol);
  // The demo advances chain time while seeding and can report dates years ahead.
  await expect(buttons.first()).toContainText("Vault value");
  await expect(news).not.toContainText("launched");
  await checkStill();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(offset).toBeGreaterThan(5);
  await expect(buttons).toHaveCount(count);
  await news.hover();
  await checkStill();
  await page.mouse.move(1, 150);
  await news.focus();
  await page.keyboard.press("Tab");
  await expect(buttons.first()).toBeFocused();
  await checkStill();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(rows[0].identity.address, "i"));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "Markets", exact: true }).first().click();
  await page.locator("li[data-row-key]").first().waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
}

const browser = await chromium.launch();
try {
  for (const [device, width] of [["desktop", 1440], ["mobile", 390]] as const) {
    const page = await browserPage(browser.newPage({ viewport: { width, height: 880 }, reducedMotion: "reduce" }));
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(app + (device === "mobile" ? "/?deployment=previous" : "/"));
    await page.locator("li[data-row-key]").first().waitFor();
    await expect(page.getByText(/Local deployment|Earlier deposit vaults|^Fee vaults$/)).toHaveCount(0);
    await page.getByRole("group", { name: "News updates" }).getByRole("button").first().waitFor();
    await page.screenshot({ path: directory + "/" + device + ".png" });
    if (device === "mobile") {
      const chips = page.getByRole("group", { name: "Show", exact: true }).getByRole("button");
      await expect(chips).toHaveCount(3);
      for (const w of [320, 360, 375, 390, 414, 430]) {
        await page.setViewportSize({ width: w, height: 880 });
        const centers = await chips.evaluateAll(nodes => nodes.map(node => {
          const { top, height } = node.getBoundingClientRect();
          return top + height / 2;
        }));
        assert(Math.max(...centers) - Math.min(...centers) < 2, `Scope controls wrapped at ${w}px`);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `Overflow at ${w}px`);
      }
      await page.setViewportSize({ width, height: 880 });
    }
    await checkNews(page);
    const seen = new Set<string>();
    let lastProgress = Date.now();
    while (seen.size < owners.size && Date.now() - lastProgress < 15_000) {
      const before = seen.size;
      const visible = await page.locator("li[data-row-key]").evaluateAll(elements => elements.map(el => el.getAttribute("data-row-key")));
      for (const key of visible) if (key) seen.add(key.toLowerCase());
      if (seen.size > before) lastProgress = Date.now();
      if (seen.size === owners.size) break;
      await page.evaluate(() => window.scrollBy(0, 650));
      await page.waitForTimeout(100);
    }
    assert.deepEqual(seen, new Set(owners.keys()));
    for (const deployment of deployments) {
      const factory = deployment.contracts.factory.toLowerCase();
      const row = rows.find(item => owners.get(item.identity.address.toLowerCase()) === factory);
      assert.ok(row);
      await page.getByPlaceholder("Search markets by name, ticker or address").fill(row.identity.address);
      const selected = page.locator("li[data-row-key]");
      await expect(selected).toHaveCount(1, { timeout: 15_000 });
      await expect(selected).toHaveAttribute("data-row-key", new RegExp("^" + row.identity.address + "$", "i"));
      await selected.locator("button").first().click();
      const action = page.getByRole("button", { name: deployment.executionVersion === 5 ? "Buy with USDC" : "Deposit", exact: true });
      await action.waitFor();
      const isPortfolio = (url: URL) => url.pathname.toLowerCase() === "/portfolio/" + row.identity.address.toLowerCase()
        && url.searchParams.get("chainId") === String(deployment.chainId)
        && url.searchParams.get("factory")?.toLowerCase() === factory;
      await expect(page).toHaveURL(isPortfolio);
      await page.screenshot({ path: directory + "/" + device + "-portfolio-" + factory + ".png", fullPage: true });
      await page.reload();
      await action.waitFor();
      await expect(page).toHaveURL(isPortfolio);
      await page.getByRole("button", { name: "Markets", exact: true }).first().click();
      await page.locator("li[data-row-key]").first().waitFor();
    }
    await page.goto(app + "/portfolio/not-an-address");
    await expect(page.getByText("This link isn't a valid market address.", { exact: true })).toBeVisible();
    await page.screenshot({ path: directory + "/" + device + "-invalid.png" });
    assert.deepEqual(errors, []);
    console.log(device, seen.size, "unique portfolios, all registry details and reload passed");
    await page.close();
  }
  await writeFile(directory + "/result.json", JSON.stringify({ portfolios: owners.size, pages: pages.map(p => p.rows.length),
    factories: Object.fromEntries(deployments.map(deployment => [deployment.contracts.factory,
      [...owners.values()].filter(owner => owner === deployment.contracts.factory.toLowerCase()).length])) }, null, 2));
} finally { await browser.close(); }

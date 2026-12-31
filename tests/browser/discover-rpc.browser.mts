/** Real shell, wallet hook, catalog client and v2 response. Only the RPC adapter and portfolio reads are fixtures. */
import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { none, ok, some } from "@fusion/catalog-contracts";
import { projectFusion } from "../../backend/src/assets/fusion.js";
import { createAssetLoadServiceV2 } from "../../backend/src/assets/loadV2.js";
import { frontend, frontendRequire } from "../helpers/paths.cts";
import { silentLogger } from "../helpers/log.mts";

const factory = "0x" + "a".repeat(40);
const execution = { kind: "source-chain" } as const;
const now = Date.now();
const rows = [1, 2, 3, 4].map(index => projectFusion({
  deploymentId: factory, execution, address: "0x" + String(index).padStart(40, "0"),
  name: "Portfolio " + index, symbol: "P" + index, creator: "0x" + "b".repeat(40),
  supply: 10n ** 18n, backing: { amount: 1_000_000n, valued: 1, total: 1 },
  block: { number: 25, hash: "0x" + "1".repeat(64), timestamp: Math.floor(now / 1000) },
  fetchedAtMs: now,
}));
const load = createAssetLoadServiceV2(async () => ok({
  rows, execution, createdAtMs: now, dataRevision: "test", clankerRanking: [],
  sources: [{ source: "fusion", status: "healthy", reason: none(), fetchedAtMs: some(now), enumeration: "complete", refresh: "idle" }],
}), { logger: silentLogger });
const bundle = await build({
  stdin: { resolveDir: frontend, loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { FusionView } from "./src/fusion/FusionView";
    import { useWallet } from "./src/fusion/live/wallet";
    import messages from "./src/fusion/i18n.json";
    const factory = ${JSON.stringify(factory)};
    const backend = { async loadShell(account, signal) {
      const result = await fetch("/api/rpc", { method: "POST", signal });
      if (!result.ok) return { kind: "error", error: { code: "READ_FAILED" } };
      return { kind: "ok", value: { now: Math.floor(Date.now()/1000), indexes: [],
        live: { factory, chainId: 8453, block: { number: 25 }, warnings: [], markets: [] } } };
    }};
    function App() {
      const wallet = useWallet();
      return <FusionView runtime={{
        backend, indexClient: { manifest: { chainId: 8453, contracts: { factory } } },
        wallet: { ...wallet, localWalletRpc: window.testDeploymentRpc, isConnected: wallet.connected, isWrongNetwork: wallet.wrongNetwork, address: wallet.account },
        i18n: { locale: "en", t: (key, _, params) => Object.entries(params ?? {})
          .reduce((text, [name, value]) => text.replaceAll("{" + name + "}", String(value)), messages.en[key] ?? key) },
        quickBuy: { busy: false, confirmations: 0, supports: () => true, buy() { throw Error("Unexpected Quick Buy"); } },
        notify: { warning(message) { throw Error(message); } },
      }} />;
    }
    createRoot(document.querySelector("main")).render(<App />);
  ` },
  tsconfig: path.join(frontend, "tsconfig.json"),
  bundle: true, platform: "browser", format: "iife", jsx: "automatic", write: false,
  define: { "process.env.NODE_ENV": '"development"', "process.env.NEXT_PUBLIC_FUSION_ENV": '""' },
});
const postcss = frontendRequire("postcss"), tailwind = frontendRequire("tailwindcss");
const styles = path.join(frontend, "app/globals.css");
const css = await postcss([tailwind({ content: [path.join(frontend, "src/**/*.{ts,tsx}")] })])
  .process(await readFile(styles, "utf8"), { from: styles });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    window.walletMethods = [];
    window.ethereum = { async request({ method }) {
      window.walletMethods.push(method);
      if (method === "eth_chainId") return "0x2105";
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [];
      throw Error("Unexpected wallet method " + method);
    }};
  });
  await page.route("http://fixture.test/", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><main></main>" }));
  await page.route("**/api/v1/load", async route => {
    const result = await load(route.request().postDataJSON());
    await route.fulfill({ status: result.status, json: result.body });
  });
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/api/rpc", async route => {
    if (++reads === 1) {
      await gate.promise;
      await route.fulfill({ status: 503 });
    } else await route.fulfill({ status: 200 });
  });
  await page.goto("http://fixture.test/");
  await page.addStyleTag({ content: css.css });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const markets = page.locator("#markets [data-row-key]");
  const readOnly = async () => {
    await expect(markets).toHaveCount(4);
    for (const market of await markets.all()) await expect(market).toBeVisible();
    await expect(page.locator("[data-fusion-mega]")).toBeDisabled();
    await expect(page.getByRole("button", { name: "My holdings" })).toBeDisabled();
    await expect(markets.locator("[data-fusion-qb]:visible").first()).toBeDisabled();
    await expect(markets.locator("button[aria-label^='Open ']").first()).toBeDisabled();
    await expect(page.locator("[data-live-block]")).toHaveCount(0);
    assert.deepEqual(await page.evaluate(() => window.walletMethods.filter(method =>
      method === "eth_requestAccounts" || method === "wallet_requestPermissions")), []);
  };
  // A pending chain read is shown on the control that waits for it, never as a banner.
  await expect(page.locator("[data-fusion-mega]")).toContainText("Connecting…");
  await expect(page.locator("[data-fusion-notice]")).toHaveCount(0);
  await readOnly();
  const stats = page.locator("[data-fusion-split]").filter({ hasText: "Markets live" });
  await expect(stats.getByText("4", { exact: true })).toBeVisible();
  await expect(stats.locator("[data-fusion-vault-total]")).toHaveText("4 USDC");
  await expect(stats.locator("button")).toHaveText(["P1 25.00%", "P2 25.00%", "P3 25.00%"]);
  // This registry reports no volume, so none is shown.
  await expect(stats).not.toContainText("24h volume");
  const headers = page.locator("#markets").getByText("Asset", { exact: true }).locator("../span");
  await expect(headers).toHaveText(["#", "Asset", "Quick buy", "Unit value", "Vault backing"]);
  const checkValues = async (view: "grid" | "list" = "list") => {
    const first = markets.first();
    if (view === "list") await expect(first).toContainText("Fusion portfolio");
    else await expect(first.getByText("Portfolio 1", { exact: true })).toBeVisible();
    await expect(first.getByText("NAV/share", { exact: true }).filter({ visible: true })).toBeVisible();
    await expect(first).not.toContainText(/Insufficient history|No source|Not reported|Fusion registry|stale/);
  };
  await checkValues();
  await expect(markets.first().locator('[title^="Value of the assets in the vault"]:visible')).toHaveText("1 USDC");
  gate.resolve();
  const retry = page.locator("[data-fusion-notice=warning] button");
  await expect(retry).toBeVisible();
  await readOnly();
  await page.setViewportSize({ width: 390, height: 844 });
  // The mobile list is virtualized. Bring its rows into view before counting them.
  const showMarkets = () => page.locator("#markets").evaluate(element => element.scrollIntoView({ behavior: "instant" }));
  await showMarkets();
  await readOnly();
  await checkValues();
  await expect(markets.first().getByText("Vault 1 USDC", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Grid", exact: true }).click();
  await checkValues("grid");
  await expect(markets.first().getByText("Vault 1 USDC", { exact: true })).toBeVisible();
  await expect(markets.first().locator("[data-fusion-qb]")).toBeDisabled();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await retry.click();
  await expect(page.locator("[data-live-block='25']")).toBeVisible();
  await showMarkets();
  await expect(markets).toHaveCount(4);
  await expect(markets.locator("[data-fusion-qb]:visible").first()).toBeEnabled();
  await expect(page.locator("[data-fusion-mega]")).toBeEnabled();
  await expect(retry).toHaveCount(0);
  assert.equal(reads, 2);
  assert.equal(await page.evaluate(() => window.walletMethods.includes("eth_requestAccounts")), false);
  await page.locator('[data-fusion-tab]').filter({ hasText: "Wallet" }).click();
  await expect.poll(() => page.evaluate(() => window.walletMethods.filter(method => method === "eth_requestAccounts").length)).toBe(1);
  // Only a test deployment says that its tokens are worthless, without widening the page on a phone.
  const notice = page.getByRole("note").filter({ hasText: "Tokens here have no real value" });
  await expect(notice).toHaveCount(0);
  await page.addInitScript(() => { window.testDeploymentRpc = "https://rpc.example.test"; });
  for (const [name, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto("http://fixture.test/");
    await page.addStyleTag({ content: css.css });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await expect(notice).toBeVisible();
    assert.ok((await notice.boundingBox())!.width <= width);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, name);
    await page.screenshot({ path: `test-results/discover-rpc/test-funds-${name}.png` });
  }
  assert.deepEqual(errors, []);
  console.log("PASS Discover shows four public rows during a delayed RPC and HTTP 503, recovers on retry and requests accounts only on click.");
} finally {
  await browser.close();
}

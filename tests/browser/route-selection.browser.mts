/** The real picker, draft store and eligibility effects. All HTTP and chain answers stay inside the fixture. */
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";
import { none, type AssetRow } from "@fusion/catalog-contracts";
import { frontend, frontendRequire } from "../helpers/paths.cts";

const origin = "https://picker.test";
const address = (i: number) => "0x" + String(i).repeat(40);
const hash = "0x" + "ab".repeat(32);
const identity = { chainId: 31337, factory: address(1), executor: address(2), token: address(3) };
const missing = { status: "unavailable", reason: "integration-missing" } as const;
function row(asset: string, symbol: string, stock = false): AssetRow {
  return {
    identity: { chainId: 8453, address: asset },
    execution: { kind: "fork", chainId: 31337, sourceChainId: 8453, instanceId: "fixture", forkBlock: { number: "1", hash } },
    classification: stock ? "stock-token" : "token",
    metadata: { name: symbol, symbol, image: none(), creator: none(), createdAtMs: none() },
    provenance: [stock ? "stocks" : "clanker"],
    valuation: { primary: missing, alternatives: [] },
    returns: { "1h": missing, "4h": missing, "12h": missing, "24h": missing },
    supplyValue: missing, volume24h: missing, holders: missing,
    capabilities: { status: "verified", deploymentId: identity.factory, funding: true, redemption: true, block: { number: "10", hash },
      ...(!stock && { clankerRoute: { kind: "v3" as const, tokens: ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as const, `0x${asset.slice(2)}` as const], fees: [3000] } }) }, extension: { kind: "none" },
  };
}
const unavailable: AssetRow = { ...row(address(5), "PENDING"),
  capabilities: { status: "unavailable", deploymentId: identity.factory, reason: "route-unavailable" } };
const rows = [row(identity.token, "SPRING"), row(address(4), "STOCK", true), unavailable];
const bundle = await build({
  stdin: { resolveDir: frontend, loader: "tsx", contents: `
    import { StrictMode, useState, useEffect } from "react";
    import { createRoot } from "react-dom/client";
    import { none } from "@fusion/catalog-contracts";
    import { BASE_USDC } from "../packages/fusion-read/src/routeQuotes";
    import { LaunchBasketStep } from "./src/fusion/create/LaunchBasketStep";
    import { useCreateFlow } from "./src/fusion/create/useCreateFlow";
    import { emptyAssetView } from "./src/fusion/assets/store";
    import messages from "./src/fusion/i18n.json";
    const rows = ${JSON.stringify(rows)};
    const { factory, executor } = ${JSON.stringify(identity)};
    const manifest = { executionVersion: 5, chainId: 31337, routePolicyVersion: 2,
      contracts: { factory, executor }, settlementToken: BASE_USDC, preview: executor };
    const block = { number: 10, hash: ${JSON.stringify(hash)}, timestamp: 1_700_000_000 };
    const unexpectedRead = async () => {
      window.routeCalls = (window.routeCalls ?? 0) + 1;
      throw new Error("Unexpected per-asset funding request");
    };
    const indexClient = {
      manifest, validate: async () => {}, unchanged: async () => {}, block: async () => block,
      route: unexpectedRead, cost: unexpectedRead, provider: { getBlock: async () => block, call: unexpectedRead },
    };

    const ui = { zh: false, t: (key, params) => Object.entries(params ?? {}).reduce((text, [name, value]) =>
      text.replaceAll("{" + name + "}", String(value)), messages.en[key] ?? key) };
    function App() {
      const [height, setHeight] = useState(10);
      const latest = height < 12 ? rows : [{ ...rows[0], capabilities: rows[2].capabilities }, ...rows.slice(1)];
      const data = { ...emptyAssetView, state: { status: "ready" }, pages: [{ rows: latest }] };
      const picker = { data, lookupQuery: none(), queryKey: "fixture", sort: "interleaved-discovery" };
      useEffect(() => {
        const advance = () => setHeight(value => value + 1);
        window.addEventListener("advance", advance);
        return () => window.removeEventListener("advance", advance);
      }, []);
      const ctx = { ui, indexClient, wallet: { isConnected: false }, snap: {
        factory: { usd: BASE_USDC }, live: { block: { ...block, number: height } },
      }};
      const [query, setQuery] = useState("");
      const [pickScope, setPickScope] = useState("all");
      const flow = useCreateFlow(ctx, picker, setPickScope);
      return <div className="mx-auto max-w-5xl" data-blocked={flow.stepBlocked(2)} data-clanker={flow.clankerTokens.join(",")}>
        <LaunchBasketStep flow={flow} controls={{ picker, query, setQuery, pickScope, setPickScope }} />
      </div>;
    }
    createRoot(document.querySelector("main")).render(<StrictMode><App /></StrictMode>);
  ` },
  tsconfig: path.join(frontend, "tsconfig.json"),
  bundle: true, platform: "browser", format: "iife", jsx: "automatic", write: false,
  define: { "process.env.NODE_ENV": '"development"' },
});

const postcss = frontendRequire("postcss"), tailwind = frontendRequire("tailwindcss");
const styles = path.join(frontend, "app/globals.css");
const { css } = await postcss([tailwind({ content: [path.join(frontend, "src/**/*.{ts,tsx}")] })])
  .process(await readFile(styles, "utf8"), { from: styles });
const output = "test-results/indexer-migration/p4-route-picker";
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
  for (const [name, viewport] of [["desktop", { width: 1280, height: 900 }], ["mobile", { width: 390, height: 844 }]] as const) {
    const page = await browser.newPage({ viewport });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const checks: unknown[] = [], registrations: unknown[] = [];
    await page.route("**/*", route => route.abort());
    await page.route(origin + "/", route => route.fulfill({
      contentType: "text/html", body: `<!doctype html><style>${css}</style><main></main>`,
    }));
    await page.route(origin + "/fonts/*.woff2", route =>
      route.fulfill({ path: path.join(frontend, "public", new URL(route.request().url()).pathname) }));
    await page.route("**/api/v1/assets/route-check", async route => {
      checks.push(route.request().postDataJSON());
      return route.abort();
    });
    await page.route("**/api/v1/assets/route-register",async route=>{registrations.push(route.request().postDataJSON());return route.abort();});
    const pick = page.locator('[data-row-key="' + identity.token + '"]');
    const stock = page.locator('[data-row-key="' + address(4) + '"]');
    const routes = page.getByLabel("Selected asset funding routes");
    const open = async () => {
      await page.goto(origin);
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await expect(pick).toBeVisible();
    };
    const capture = async (state: string) => {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: output + "/" + name + "-" + state + ".png", fullPage: true, animations: "disabled" });
    };
    const advance = () => page.evaluate(() => window.dispatchEvent(new Event("advance")));
    const blocked = (expected: boolean) => expect(page.locator("[data-blocked]")).toHaveAttribute("data-blocked", String(expected));
    await open();
    for (const name of ["Trending", "Stocks", "Clanker", "All"]) {
      await page.locator("#launch-assets").getByRole("button", { name, exact: true }).click({ timeout: 3000 });
    }
    // An unverified launch stays visible with its reason, and neither a click nor a key selects it.
    const pending = page.locator('[data-row-key="' + address(5) + '"]');
    await expect(pending).toContainText("Not verified yet. Can't be added to a basket");
    await expect(pending).toHaveAttribute("aria-disabled", "true");
    await pending.click({ force: true });
    await pending.dispatchEvent("keydown", { key: "Enter", bubbles: true });
    await expect(pending).toHaveAttribute("aria-selected", "false");
    await expect(routes).toHaveCount(0);
    await blocked(true);
    for (const tab of ["Trending", "Clanker"]) {
      await page.locator("#launch-assets").getByRole("button", { name: tab, exact: true }).click();
      await pick.click();
      await expect(routes).toContainText("SPRING: Ready");
      await blocked(false);
      await capture(tab.toLowerCase());
      await pick.click();
    }
    await pick.click();
    await expect(routes).toContainText("SPRING: Ready");
    await stock.click();
    await expect(routes).toContainText("STOCK: Ready");
    await blocked(false);
    await capture("ready");
    assert.equal(await page.evaluate(() => Reflect.get(window, "routeCalls") ?? 0), 0);
    await open();
    await expect(routes).toContainText("SPRING: Ready");
    await blocked(false);
    await capture("restored");
    await stock.click();
    await advance();
    await blocked(false);
    await expect(page.locator("[data-blocked]")).toHaveAttribute("data-clanker", identity.token);
    await expect(routes).toContainText("SPRING: Ready");
    await advance();
    await expect(routes).toContainText("no longer verified");
    await blocked(true);
    await capture("stale");
    await pick.click();
    assert.deepEqual(checks,[]);
    assert.deepEqual(registrations,[]);
    assert.equal(await page.evaluate(()=>Reflect.get(window,"routeCalls")??0),0);
    assert.deepEqual(errors, []);
    await page.close();
    console.log("PASS", name, "picker restore, immediate selection, stock, new block, revoked route and removal without route requests.");
  }
} finally {
  await browser.close();
}

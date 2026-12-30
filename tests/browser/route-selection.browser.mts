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
    capabilities: { status: "unverified", deploymentId: identity.factory }, extension: { kind: "none" },
  };
}
const rows = [row(identity.token, "SPRING"), row(address(4), "STOCK", true)];
const bundle = await build({
  stdin: { resolveDir: frontend, loader: "tsx", contents: `
    import { StrictMode, useState, useEffect } from "react";
    import { createRoot } from "react-dom/client";
    import { Interface, keccak256 } from "ethers";
    import { none } from "@fusion/catalog-contracts";
    import { UnregisteredVaultAsset } from "../packages/fusion-read/src/vaultRoutes";
    import { BASE_USDC } from "../packages/fusion-read/src/routeQuotes";
    import { LaunchBasketStep } from "./src/fusion/create/LaunchBasketStep";
    import { useCreateFlow } from "./src/fusion/create/useCreateFlow";
    import { vaultGross } from "./src/fusion/index/feePolicy";
    import { emptyAssetView } from "./src/fusion/assets/store";
    import messages from "./src/fusion/i18n.json";
    const [token, stock] = ${JSON.stringify(rows)};
    const { factory, executor } = ${JSON.stringify(identity)};
    const manifest = { executionVersion: 5, chainId: 31337, routePolicyVersion: 1,
      contracts: { factory, executor }, settlementToken: BASE_USDC, preview: executor };
    const block = { number: 10, hash: ${JSON.stringify(hash)}, timestamp: 1_700_000_000 };
    const preview = new Interface(["function simulate(bytes) returns(address,bytes32,uint256,uint256,uint256,uint256)"]);
    const indexClient = {
      manifest, validate: async () => {}, unchanged: async () => {}, block: async () => block,
      async route(asset) {
        if (asset === token.identity.address && !window.registered) throw new UnregisteredVaultAsset();
        return { route: asset === stock.identity.address ? { kind: "aerodrome", pool: executor }
          : { kind: "v3", tokens: [BASE_USDC, asset], fees: [500] }, ratio: { numerator: 1n, denominator: 1n } };
      },
      cost: async () => 1_000_000n,
      provider: {
        getBlock: async () => block,
        async call({ data }) {
          const [creation] = preview.decodeFunctionData("simulate", data);
          return preview.encodeFunctionResult("simulate", [factory, keccak256(creation),
            vaultGross(1_000_000n, 2_000_000n), 10n ** 18n, 1_000_000n, 900_000n]);
        },
      },
    };
    const data = { ...emptyAssetView, state: { status: "ready" }, pages: [{ rows: [token, stock] }] };
    const picker = { data, lookupQuery: none(), queryKey: "fixture", sort: "interleaved-discovery" };
    const ui = { zh: false, t: (key, params) => Object.entries(params ?? {}).reduce((text, [name, value]) =>
      text.replaceAll("{" + name + "}", String(value)), messages.en[key] ?? key) };
    function App() {
      const [height, setHeight] = useState(10);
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
      return <div className="mx-auto max-w-5xl" data-blocked={flow.stepBlocked(2)}>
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
    let stage: "offline" | "candidate" | "confirmed" = "candidate";
    const registration = Promise.withResolvers<void>();
    await page.route("**/*", route => route.abort());
    await page.route(origin + "/", route => route.fulfill({
      contentType: "text/html", body: `<!doctype html><style>${css}</style><main></main>`,
    }));
    await page.route(origin + "/fonts/*.woff2", route =>
      route.fulfill({ path: path.join(frontend, "public", new URL(route.request().url()).pathname) }));
    await page.route("**/api/v1/assets/route-check", async route => {
      checks.push(route.request().postDataJSON());
      if (stage === "offline") return route.abort();
      return route.fulfill({ json: { status: "registration_required" } });
    });
    await page.route("**/api/v1/assets/route-register", async route => {
      registrations.push(route.request().postDataJSON());
      if (stage === "candidate") return route.abort();
      await registration.promise;
      await page.evaluate(() => Reflect.set(window, "registered", true));
      return route.fulfill({ json: { status: "ready", block: 10, hash } });
    });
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
    await pick.click();
    await expect(routes).toContainText("Couldn’t check");
    await blocked(true);
    assert.deepEqual(registrations, [identity]);
    await capture("error");
    await page.getByText("Check again", { exact: true }).click();
    await expect(routes).toContainText("select it again");
    await open(); // restore the saved draft under StrictMode
    await expect(routes).toContainText("select it again");
    await capture("restored");
    await blocked(true);
    stage = "offline";
    await advance();
    await expect(routes).toContainText("Couldn’t check");
    stage = "candidate";
    await advance();
    await expect(routes).toContainText("select it again");
    await page.locator("#launch-assets input").first().fill("SPRING");
    assert.deepEqual(registrations, [identity]);
    await pick.click();
    await stock.click();
    await expect(routes).toContainText("STOCK: Ready");
    await blocked(false);
    assert.deepEqual(registrations, [identity]);
    stage = "confirmed";
    // Two activations in the same render must share the in-flight selection.
    await pick.evaluate(row => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await expect.poll(() => registrations.length).toBe(2);
    await expect(routes).toContainText("Checking SPRING");
    await blocked(true);
    await advance();
    await capture("checking");
    registration.resolve();
    await expect(routes).toContainText("SPRING: Ready");
    await blocked(false);
    await capture("ready");
    await pick.click();
    await pick.click();
    await expect(routes).toContainText("SPRING: Ready");
    await blocked(false);
    assert.deepEqual(registrations, [identity, identity]);
    assert(checks.length >= 5);
    for (const request of checks) assert.deepEqual(request, { ...identity, readOnly: true });
    assert.deepEqual(errors, []);
    await page.close();
    console.log("PASS", name, "picker restore, refresh, retry, block changes, stock, explicit selection and registered route.");
  }
} finally {
  await browser.close();
}

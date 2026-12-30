/** Loading rules for every page: the address picks the page, the loader stays until its content exists, and
 * every wait ends. Real shell, catalog client and v2 responses; the RPC adapter is a fixture whose reads are held. */
import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium, expect, type Page } from "@playwright/test";
import { none, ok, some } from "@fusion/catalog-contracts";
import { projectFusion } from "../../backend/src/assets/fusion.js";
import { createAssetLoadServiceV2 } from "../../backend/src/assets/loadV2.js";
import { frontend, frontendRequire } from "../helpers/paths.cts";
import { silentLogger } from "../helpers/log.mts";

const origin = "http://fixture.test";
const factory = "0x" + "a".repeat(40), market = "0x" + "1".padStart(40, "0");
const execution = { kind: "source-chain" } as const;
const now = Date.now();
const rows = [1, 2, 3].map(index => projectFusion({
  deploymentId: factory, execution, address: "0x" + String(index).padStart(40, "0"),
  name: "Portfolio " + index, symbol: "P" + index, creator: "0x" + "b".repeat(40),
  supply: 10n ** 18n, backing: { amount: 1_000_000n, valued: 1, total: 1 },
  block: { number: 25, hash: "0x" + "1".repeat(64), timestamp: Math.floor(now / 1000) }, fetchedAtMs: now,
}));
const load = createAssetLoadServiceV2(async () => ok({
  rows, execution, createdAtMs: now, dataRevision: "test", clankerRanking: [],
  sources: [{ source: "fusion", status: "healthy", reason: none(), fetchedAtMs: some(now), enumeration: "complete", refresh: "idle" }],
}), { logger: silentLogger });
const shell = `
  import { createRoot } from "react-dom/client";
  import { FusionView } from "./src/fusion/FusionView";
  import messages from "./src/fusion/i18n.json";
  const factory = ${JSON.stringify(factory)};
  const backend = {
    async loadShell(account, signal) {
      const result = await fetch("/api/rpc", { method: "POST", signal });
      if (!result.ok) return { kind: "error", error: { code: "READ_FAILED" } };
      return { kind: "ok", value: { now: Math.floor(Date.now()/1000), indexes: [],
        live: { factory, chainId: 8453, block: { number: 25 }, warnings: [], markets: [] } } };
    },
    loadTokenSnapshot: () => new Promise(() => {}),
  };
  const wallet = { isConnected: false, isWrongNetwork: false, async connect() {}, async switchChain() {} };
  const runtime = { backend, wallet, indexClient: { manifest: { chainId: 8453, contracts: { factory } } },
    i18n: { locale: "en", t: (key, _, params) => Object.entries(params ?? {})
      .reduce((text, [name, value]) => text.replaceAll("{" + name + "}", String(value)), messages.en[key] ?? key) }, notify: {} };
  createRoot(document.querySelector("main")).render(<FusionView runtime={runtime} />);
`;
const startup = `
  import { createRoot } from "react-dom/client";
  import StandaloneApp from "./src/fusion/StandaloneApp";
  createRoot(document.querySelector("main")).render(<StandaloneApp />);
`;
/** The hooks behind the Discover totals and the selected assets. Every read throws until the page sets `repaired`. */
const throwingReads = `
  import { createRoot } from "react-dom/client";
  import { some } from "@fusion/catalog-contracts";
  import { assetSession, useSelectedAssets } from "./src/fusion/assets/useAssetData";
  import { useDiscoverTotals } from "./src/fusion/assets/useDiscoverTotals";
  import { assetPickerQuery } from "./src/fusion/assets/views";
  const query = assetPickerQuery({ chainId: 8453, contracts: { factory: ${JSON.stringify(factory)} } }, "all").value;
  const { client } = assetSession(query.scope, 8453);
  const read = client.read;
  client.read = async (request, signal) => {
    if (!window.repaired) throw new Error("defect");
    return read(request, signal);
  };
  const selected = [{ address: ${JSON.stringify(market)}, name: "Draft name" }];
  function Probe() {
    const totals = useDiscoverTotals(some(query), undefined);
    const lookup = useSelectedAssets(query, selected);
    return <>
      <p id="totals">{totals.status}</p>
      <p id="lookup">{[lookup.status, lookup.error?.code, lookup.selected[0].name].filter(Boolean).join(" ")}</p>
      <button onClick={lookup.retry}>Try again</button>
    </>;
  }
  createRoot(document.querySelector("main")).render(<Probe />);
`;
async function script(contents: string): Promise<string> {
  const result = await build({
    stdin: { resolveDir: frontend, loader: "tsx", contents }, tsconfig: path.join(frontend, "tsconfig.json"),
    bundle: true, platform: "browser", format: "iife", jsx: "automatic", write: false,
    define: { "process.env.NODE_ENV": '"production"', "process.env.NEXT_PUBLIC_FUSION_ENV": '""' },
  });
  return result.outputFiles[0].text;
}
const [shellScript, startupScript, throwingScript] = await Promise.all([script(shell), script(startup), script(throwingReads)]);
const postcss = frontendRequire("postcss"), tailwind = frontendRequire("tailwindcss");
const styles = path.join(frontend, "app/globals.css");
const { css } = await postcss([tailwind({ content: [path.join(frontend, "src/**/*.{ts,tsx}")] })])
  .process(await readFile(styles, "utf8"), { from: styles });

/** A request that waits for the test, then succeeds or fails. */
function gate() {
  const { promise, resolve } = Promise.withResolvers<"ok" | "fail">();
  return { promise, open: () => resolve("ok"), fail: () => resolve("fail") };
}

/** Words that describe the implementation. None may reach a visitor in any loading, ready or failed state. */
const INTERNAL = /snapshot|registry|coverage|observed|\bfork\b|capabilit|\bstale\b|no source|not reported|insufficient history|deployment|configured|31337/i;

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
async function open(pathname: string, contents: string, mobile = false) {
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const markets = gate(), chain = gate(), config = gate();
  await page.clock.install();
  await page.route(origin + "/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><style>${css}</style><main></main>` }));
  await page.route("**/api/v1/load", async route => {
    if (await markets.promise === "fail") return route.fulfill({ status: 503, json: { code: "BROKEN" } });
    const result = await load(route.request().postDataJSON());
    return route.fulfill({ status: result.status, json: result.body });
  });
  await page.route("**/api/rpc", async route => route.fulfill({ status: await chain.promise === "ok" ? 200 : 503 }));
  await page.route("**/api/config", async route => { await config.promise; return route.fulfill({ status: 503 }); });
  await page.goto(origin + pathname);
  // Every page that is drawn, however briefly, leaves its name here.
  await page.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(window, { seenPages: seen });
    new MutationObserver(() => {
      if (document.querySelector("#markets")) seen.add("markets");
      if (document.querySelector("[data-fusion-market-loading]")) seen.add("market");
    }).observe(document, { childList: true, subtree: true });
  });
  await page.addScriptTag({ content: contents });
  const seen = () => page.evaluate(() => [...(window as unknown as { seenPages: Set<string> }).seenPages]);
  const clean = async () => assert.doesNotMatch(await page.locator("body").innerText(), INTERNAL);
  return { page, markets, chain, config, seen, clean, async close() { assert.deepEqual(errors, []); await page.close(); } };
}
const list = (page: Page) => page.locator("#markets");

async function marketsWaitForRows(mobile: boolean) {
  const { page, markets, chain, seen, clean, close } = await open("/", shellScript, mobile);
  await expect(page.getByText("Loading markets…")).toBeVisible();
  chain.open();
  await page.clock.runFor(1_000);
  assert.deepEqual(await seen(), [], "the page must not appear before its rows");
  await page.clock.runFor(8_000);
  await expect(page.getByText("This is taking longer than usual…")).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  markets.open();
  await expect(list(page).locator("[data-row-key]")).toHaveCount(3);
  await expect(page.locator("[data-fusion-notice]")).toHaveCount(0);
  await clean();
  await close();
}

async function failedMarketsEndTheLoader() {
  const { page, markets, chain, clean, close } = await open("/", shellScript);
  chain.open();
  markets.fail();
  const notice = list(page).getByRole("alert");
  await expect(notice).toContainText("Markets couldn’t load. Try again.");
  await expect(notice.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(list(page).getByText("Unit value", { exact: true })).toHaveCount(0);
  await clean();
  await close();
}

async function chainWaitStaysOnItsControls() {
  const { page, markets, chain, close } = await open("/", shellScript);
  const launch = page.locator("[data-fusion-mega]").first();
  markets.open();
  await expect(launch).toContainText("Connecting…");
  await expect(launch).toBeDisabled();
  await expect(page.locator("[data-fusion-notice]")).toHaveCount(0);
  const top = (await list(page).boundingBox())?.y;
  chain.open();
  await expect(launch).toContainText("Launch a market");
  assert.equal((await list(page).boundingBox())?.y, top, "finishing the chain read must not move the list");
  await close();
}

async function marketLinkNeverShowsTheHomepage() {
  const { page, markets, chain, seen, clean, close } = await open(`/portfolio/${market}`, shellScript);
  await expect(page.locator("[data-fusion-market-loading]")).toBeVisible();
  markets.open();
  const loading = page.locator("[data-fusion-market-loading]");
  await expect(loading.getByRole("heading", { name: "P1" })).toBeVisible();
  await expect(loading).toContainText("Portfolio 1");
  await expect(loading).toContainText("1 USDC");
  chain.open();
  await expect(page.locator("[data-live-block]")).toBeVisible();
  await expect(loading).toBeVisible();
  assert.deepEqual(await seen(), ["market"]);
  await clean();
  await close();
}

async function failedMarketLinkOffersRetry() {
  const { page, markets, chain, seen, clean, close } = await open(`/portfolio/${market}`, shellScript);
  markets.open();
  chain.fail();
  await expect(page.getByRole("alert")).toContainText("This market couldn't be loaded.");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  assert.deepEqual((await seen()).filter(name => name !== "market"), []);
  await clean();
  await close();
}

async function launchNamesItsOwnWait() {
  const { page, markets, chain, clean, close } = await open("/launch", shellScript);
  await expect(page.getByText("Preparing your launch…")).toBeVisible();
  markets.open();
  await expect(page.getByText("Loading markets…")).toHaveCount(0);
  chain.fail();
  await expect(page.getByRole("alert")).toContainText("Couldn’t load on-chain data");
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(1);
  await clean();
  await close();
}

async function startupEnds() {
  const { page, config, clean, close } = await open("/launch", startupScript);
  await expect(page.getByText("Preparing your launch…")).toBeVisible();
  await page.clock.runFor(8_100);
  await expect(page.getByText("This is taking longer than usual…")).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  config.open();
  await expect(page.getByRole("alert")).toContainText("Fusion couldn't start.");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await clean();
  await close();
}

/** `close` also proves that no rejection was left unhandled. */
async function throwingReadsEndTheirWait() {
  const { page, markets, close } = await open("/", throwingScript);
  const totals = page.locator("#totals"), lookup = page.locator("#lookup");
  await expect(totals).toHaveText("failed");
  await expect(lookup).toHaveText("failed INVALID_CONTRACT Draft name");
  markets.open();
  await page.evaluate(() => { Object.assign(window, { repaired: true }); });
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(lookup).toHaveText("ready Portfolio 1");
  await page.clock.runFor(60_000);
  await expect(totals).toHaveText("ready");
  await close();
}

try {
  await Promise.all([marketsWaitForRows(false), marketsWaitForRows(true), failedMarketsEndTheLoader(), chainWaitStaysOnItsControls(),
    marketLinkNeverShowsTheHomepage(), failedMarketLinkOffersRetry(), launchNamesItsOwnWait(), startupEnds(), throwingReadsEndTheirWait()]);
  console.log("PASS loading states: loader held until rows, failures end it, chain waits stay on their buttons, market links never show the homepage, startup ends, reads that throw end their wait.");
} finally {
  await browser.close();
}

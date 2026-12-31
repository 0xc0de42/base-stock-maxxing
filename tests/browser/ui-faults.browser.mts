/** No single failure may blank the page. Each case breaks one component of the real UI, checks that a message and a
 * retry take its place while the rest keeps working, then repairs it and tries again. The market is the preview's. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect, type Page } from "@playwright/test";
import { build, type Plugin } from "esbuild";
import { frontend, frontendRequire } from "../helpers/paths.cts";

const stockLogos: Record<string, string> = JSON.parse(await readFile(path.join(frontend, "config/cstock-icons.json"), "utf8"));
const DEFECT = "injected defect";
const REVIEW_FAILED = "The review couldn't be shown. Nothing was bought.";
const SECTION_FAILED = "This section couldn't be shown.";
const PAGE_FAILED = "This page couldn't be shown.";
const START_FAILED = "Fusion couldn't start.";
const DRAFT_NOT_SAVED ="Draft kept for this session only";
/** Loopback, because the preview needs a secure context. Every request is answered by the test. */
const origin = "http://localhost";

/** The components a case can break, by file. */
const BREAKABLE: Record<string, string> = {
  AssetTicker: "discover/AssetTicker.tsx",
  AssetDiscoverStats: "discover/AssetDiscoverStats.tsx",
  Hero: "discover/Hero.tsx",
  DiscoverView: "discover/DiscoverView.tsx",
  MarketList: "discover/MarketList.tsx",
  QuickBuyReviewDialog: "discover/QuickBuyReviewDialog.tsx",
  CreateView: "create/CreateView.tsx",
  OriginalIndexLaunchReview: "index/OriginalIndexLaunchReview.tsx",
  OriginalIndexDetail: "index/OriginalIndexDetail.tsx",
  FusionView: "shell/FusionView.tsx",
  QuickBuyAlerts: "live/QuickBuyAlerts.tsx",
};

/** The launch form's check of a picked asset. A case can break it like a component; it then rejects. */
const ASSET_CHECK = "checkIndexBasketEligibility";

/** The preview wallet's signer. A case can break it: it then rejects with an object that throws when it is read, as one
 * from an extension can, so the button that asked for it can't show the failure. */
const SIGNER = "signer";
/** What the preview wallet answers while the page names it in `brokenComponents`: a refusal, before anything is signed. */
const REFUSALS = { signer: "refused signer", prepareQuickBuy: "refused session" };
const REFUSED = "Wallet is on the wrong network.";

/** Wraps each component, so that it throws while it renders for as long as the page names it in `brokenComponents`. */
const breakable: Plugin = {
  name: "breakable-components",
  setup(bundler) {
    for (const [component, file] of Object.entries(BREAKABLE)) {
      const source = path.join(frontend, "src/fusion", file);
      const pattern = new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$");
      bundler.onLoad({ filter: pattern }, async () => {
        const text = await readFile(source, "utf8");
        const declaration = `export function ${component}(`;
        assert(text.includes(declaration), `${file} no longer exports ${component}`);
        const contents = `${text.replace(declaration, `function ${component}Kept(`)}
export function ${component}(props: any) {
  if ((window as any).brokenComponents?.includes("${component}")) throw new TypeError("${DEFECT}");
  return <${component}Kept {...props} />;
}`;
        return { contents, loader: "tsx" };
      });
    }
    bundler.onLoad({ filter: /[\\/]index[\\/]basketEligibility\.ts$/ }, async ({ path: source }) => {
      const text = await readFile(source, "utf8");
      const declaration = `export async function ${ASSET_CHECK}(`;
      assert(text.includes(declaration), `${source} no longer exports ${ASSET_CHECK}`);
      const contents = `${text.replace(declaration, `async function ${ASSET_CHECK}Kept(`)}
export async function ${ASSET_CHECK}(...args: Parameters<typeof ${ASSET_CHECK}Kept>) {
  if ((window as any).brokenComponents?.includes("${ASSET_CHECK}")) throw new TypeError("${DEFECT}");
  return ${ASSET_CHECK}Kept(...args);
}`;
      return { contents, loader: "ts" };
    });
    bundler.onLoad({ filter: /[\\/]preview[\\/]runtime\.ts$/ }, async ({ path: source }) => {
      let text = await readFile(source, "utf8");
      for (const [answer, refusal] of Object.entries(REFUSALS)) {
        const declaration = `${answer}: async () => `;
        assert(text.includes(declaration), `${source} no longer has a ${answer}`);
        text = text.replace(declaration, `${declaration}(window as any).brokenComponents?.includes("${refusal}")
      ? err({ code: "WRONG_NETWORK" as const, message: "${REFUSED}" }) : `);
      }
      const declaration = `${SIGNER}: async () => `;
      assert(text.includes(declaration), `${source} no longer has a ${SIGNER}`);
      const contents = text.replace(declaration, `${declaration}(window as any).brokenComponents?.includes("${SIGNER}")
      ? Promise.reject({ get message() { throw new TypeError("${DEFECT}"); } }) : `);
      return { contents, loader: "ts" };
    });
  },
};

async function script(contents: string): Promise<string> {
  const built = await build({
    stdin: { contents, resolveDir: frontend, loader: "tsx" },
    tsconfig: path.join(frontend, "tsconfig.json"),
    bundle: true, platform: "browser", format: "iife", jsx: "automatic", target: "es2022", write: false,
    plugins: [breakable], loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "process.env.ENV": '"PREVIEW"', "process.env.NEXT_PUBLIC_FUSION_ENV": '"PREVIEW"',
      "process.env.NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN": '""' },
  });
  return built.outputFiles[0].text;
}
const mount = `import { createRoot } from "react-dom/client"; const root = document.getElementById("fusion-preview-root");`;
const failure = `Object.assign(new Error("${DEFECT}"), { digest: "42" })`;
const factory = "0x" + "4".repeat(40);
/** The shell with the combined launch, which no deployment offers yet. Its port is the fixture of `combined-ui`. */
const combinedApp = `${mount}
  import { useEffect, useState } from "react";
  import { FusionView } from "./src/fusion/FusionView";
  import messages from "./src/fusion/i18n.json";
  import { createFixturePort, DEFAULT_SCENARIO } from ${JSON.stringify(path.resolve("tests/browser/fixtures/combined-port.ts"))};
  const now = Math.floor(Date.now() / 1000), notices = window.notices = [], notify = (message) => { notices.push(message); };
  const live = { factory: "${factory}", chainId: 31337, block: { number: 1, hash: "0x" + "1".repeat(64), timestamp: now }, warnings: [], markets: [] };
  const runtime = {
    backend: { loadShell: async () => ({ kind: "ok", value: { now, indexes: [], scope: "fixture", live } }), ...window.fixtureBackend },
    indexClient: { manifest: { chainId: 31337, contracts: { factory: "${factory}" } } },
    combined: { ...createFixturePort({ useState, useEffect }, [], () => DEFAULT_SCENARIO), ...window.fixturePort },
    wallet: { available: true, isConnected: false, isWrongNetwork: false, connect() {}, async switchChain() {}, ...window.fixtureWallet },
    i18n: { locale: "en", t: (key) => messages.en[key] ?? key },
    quickBuy: { busy: false, confirmations: 0, supports: () => true, buy() {} },
    notify: { success: notify, error: notify, warning: notify, info: notify },
  };
  createRoot(root).render(<FusionView runtime={runtime} />);`;
const [preview, app, combined, pageError, layoutError] = await Promise.all([
  // Next.js runs the first import before the page. The preview does it here.
  script(`import "./instrumentation-client"; import "./src/fusion/preview/entry";`),
  script(`${mount} import App from "./src/fusion/StandaloneApp"; createRoot(root).render(<App />);`),
  script(combinedApp),
  script(`${mount} import Failed from "./app/error"; createRoot(root).render(<Failed error={${failure}} />);`),
  script(`import { createRoot } from "react-dom/client"; import Failed from "./app/global-error";
    createRoot(document).render(<Failed error={${failure}} />);`),
]);

// The real styles matter: without them a dialog is not fixed, and reaching it scrolls its row out of the list.
const postcss = frontendRequire("postcss"), tailwind = frontendRequire("tailwindcss");
const styles = path.join(frontend, "app/globals.css");
const { css } = await postcss([tailwind({ content: [path.join(frontend, "{src,app}/**/*.{ts,tsx}")] })])
  .process(await readFile(styles, "utf8"), { from: styles });

const address = (digit: string) => "0x" + digit.repeat(40);
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const deployment = {
  configured: true,
  manifest: {
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5, routePolicyVersion: 1, deploymentBlock: 1,
    settlementToken: usdc, preview: address("2"),
    contracts: { factory: address("4"), implementation: address("5"), executor: address("6") },
    assets: [{ address: usdc, label: "USDC" }],
  },
};

/** The same deployment without its contracts, and the older kind that the app no longer opens. */
const { contracts: _contracts, ...incomplete } = deployment.manifest;
const native = { schemaVersion: 1, venue: "clanker", chainId: 31337, settlementToken: usdc, maxSupply: "100", deploymentBlock: 1,
  contracts: deployment.manifest.contracts };

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });

/** Opens a page with `broken` components and the extension in `wallet`. Closing it checks what was logged and that
 * nothing escaped. */
async function open(contents: string, broken: string[] = [], pathname = "/", wallet = "undefined") {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10_000);
  const escaped: string[] = [], failed: string[] = [], uncaught: string[] = [];
  page.on("pageerror", (error) => escaped.push(error.message));
  page.on("console", (message) => {
    const text = message.text();
    if (!text.startsWith("{")) return;
    const { event, section, source, error } = JSON.parse(text);
    if (event === "page.fatal") uncaught.push(`${source}: ${error?.message}`);
    if (event !== "section.failed") return;
    assert.equal(error.message, DEFECT);
    if (!failed.includes(section)) failed.push(section);
  });
  await page.addInitScript((names) => Object.assign(window, { brokenComponents: names }), broken);
  await page.addInitScript(`window.ethereum = ${wallet};`);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/config") return route.fulfill({ json: deployment });
    if (url.pathname.startsWith("/api/")) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
    if (url.pathname === "/script.js") return route.fulfill({ contentType: "text/javascript", body: contents });
    if (/^\/cstocks\/[a-f0-9]{64}\.png$/.test(url.pathname)) return route.fulfill({ path: path.join(frontend, "public", url.pathname) });
    if (path.extname(url.pathname)) return route.fulfill({ status: 404 });
    return route.fulfill({ contentType: "text/html",
      body: `<!doctype html><html><head><style>${css}</style></head><body><div id="fusion-preview-root"></div><script src="/script.js"></script></body></html>` });
  });
  await page.goto(origin + pathname);
  return {
    page,
    breakNow: (...names: string[]) => page.evaluate((next) => void Object.assign(window, { brokenComponents: next }), names),
    uncaught,
    async close(sections: string[], expected: string[] = []) {
      assert.deepEqual(failed, sections, "each failed section is logged by its name");
      assert.deepEqual(escaped, expected.map(() => DEFECT), "nothing else escapes as an uncaught error");
      assert.deepEqual(uncaught, expected, "what nobody caught is logged");
      await page.close();
    },
  };
}
type Opened = Awaited<ReturnType<typeof open>>;

const notice = (page: Page) => page.locator("[data-fusion-notice=danger]").filter({ hasText: SECTION_FAILED });
const navigation = (page: Page) => page.getByRole("navigation", { name: "Quick menu" });
const goTo = (page: Page, name: string) => navigation(page).getByRole("button", { name, exact: true }).click();
const launchName = (page: Page) => page.locator("#fusion-create-name");
const markets = (page: Page) => page.locator("#markets [data-row-key]");
const buyButton = (page: Page) => page.locator("#markets button[data-fusion-qb]:visible").first();
const review = (page: Page) => page.getByRole("dialog", { name: "Quick Buy review" });

async function openPortfolio(page: Page) {
  await page.locator("#markets").getByRole("textbox").first().fill("GRAD7");
  await page.getByRole("button", { name: "Open GRAD7", exact: true }).first().click();
}

/** Fills in a launch with one stock and opens its review. */
async function composeLaunch(page: Page) {
  const press = (name: string | RegExp) => page.getByRole("button", { name, exact: true }).first().click();
  await launchName(page).fill("Mix");
  await page.locator("#fusion-create-symbol").fill("MIX");
  await press(/^02 /);
  const picker = page.locator("#launch-assets");
  await picker.getByRole("button", { name: "Stocks", exact: true }).click();
  await picker.locator("tbody tr[data-row-key]").first().click();
  await press(/^04 /);
}

/** A ready stock stays usable while nested portfolio checks fail and then recover. */
async function assetCheckFailsUnexpectedly() {
  const { page, breakNow, close } = await open(preview, [ASSET_CHECK], "/launch");
  const logged = new Set<string>();
  page.on("console", (message) => { if (message.text().includes('"basket.eligibility.defect"')) logged.add(JSON.parse(message.text()).error.message); });
  await launchName(page).fill("Mix");
  await page.locator("#fusion-create-symbol").fill("MIX");
  await page.getByRole("button", { name: /^02 / }).first().click();
  const picker = page.locator("#launch-assets");
  await picker.getByRole("button", { name: "Stocks", exact: true }).click();
  await picker.locator("tbody tr[data-row-key]").first().click();
  await picker.getByRole("button", { name: "Fusion", exact: true }).click();
  // One more than the two nested checks that run at a time.
  for (const row of [0, 1, 2]) await picker.locator("tbody tr[data-row-key]").nth(row).click();
  const checks = page.getByRole("list", { name: "Selected asset funding routes" }).getByRole("listitem");
  await expect(checks).toHaveText([/: Ready$/, ...Array(3).fill(/Couldn’t check this asset right now\.$/)]);
  assert.deepEqual([...logged], [DEFECT]);
  await breakNow();
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(checks).toHaveText(Array(4).fill(/: Ready$/));
  await expect(page.getByRole("button", { name: "Check again" })).toHaveCount(0);
  await close([]);
}

/** A quick buy, a trade and a launch that fail in a way they can't show are logged once and send nothing. Their buttons
 * work again. */
async function transactionButtonsFailUnexpectedly() {
  const { page, breakNow, close } = await open(preview, [SIGNER]);
  const logged: string[] = [];
  page.on("console", (message) => {
    if (!message.text().includes('"transaction.action.defect"')) return;
    const { action, error } = JSON.parse(message.text());
    logged.push(`${action}: ${error.message}`);
  });
  const expected: string[] = [];
  const failsOnce = async (action: string, button: ReturnType<Page["locator"]>) => {
    expected.push(`${action}: ${DEFECT}`);
    await expect.poll(() => logged).toEqual(expected);
    await expect(button).toBeEnabled();
    await expect(page.getByText(/Confirmed 0x/)).toHaveCount(0);
  };

  await buyButton(page).click();
  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  await failsOnce("quick-buy", buyButton(page));
  await expect(page.getByRole("region", { name: "Transaction alerts" })).toHaveCount(0);

  await openPortfolio(page);
  await page.getByRole("button", { name: "Review quote" }).click();
  const trade = page.getByRole("button", { name: "Confirm buy" });
  await trade.click();
  await failsOnce("portfolio-trade", trade);

  await goTo(page, "Launch a market");
  await composeLaunch(page);
  const launch = page.locator("button[data-fusion-mega]").filter({ hasText: /^Launch portfolio$/ });
  await launch.click();
  await failsOnce("launch", launch);
  await expect(page).toHaveURL(`${origin}/launch`);
  await breakNow();
  await launch.click();
  await expect(page).not.toHaveURL(`${origin}/launch`);
  assert.deepEqual(logged, expected);
  await close([]);
}

/** A quick buy, a trade and a launch that the wallet refuses show its message and send nothing. */
async function walletRefusesTransactions(refusal: string) {
  const { page, breakNow, close } = await open(preview, [refusal]);
  const refused = page.getByText(REFUSED, { exact: true }).first();
  const nothingSent = async () => {
    await expect(refused).toBeVisible();
    await expect(page.getByText(/Confirmed 0x/)).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Transaction alerts" })).toHaveCount(0);
  };

  await buyButton(page).click();
  // A refused session stops the buy before its review.
  if (refusal === REFUSALS.signer) await review(page).getByRole("button", { name: "Confirm buy" }).click();
  await nothingSent();
  await expect(review(page)).toHaveCount(0);
  await expect(buyButton(page)).toBeEnabled();

  await openPortfolio(page);
  await page.getByRole("button", { name: "Review quote" }).click();
  await page.getByRole("button", { name: "Confirm buy" }).click();
  await nothingSent();
  // The refused quote is gone, so the next one is reviewed again.
  await expect(page.getByRole("button", { name: "Review quote" })).toBeEnabled();

  await goTo(page, "Launch a market");
  await composeLaunch(page);
  const launch = page.locator("button[data-fusion-mega]").filter({ hasText: /^Launch portfolio$/ });
  await launch.click();
  await nothingSent();
  await expect(launch).toBeDisabled();
  await expect(page).toHaveURL(`${origin}/launch`);
  await breakNow();
  await close([]);
}

/** The section shows the message and logs its name, the navigation stays, and a retry brings the section back. */
async function failsInPlace(component: string, section: string, content: (page: Page) => ReturnType<Page["locator"]>,
  reach: { pathname?: string; act?: (page: Page) => Promise<void> } = {}) {
  const { page, breakNow, close } = await open(preview, [component], reach.pathname);
  await reach.act?.(page);
  await expect(notice(page)).toHaveCount(1);
  await expect(navigation(page)).toBeVisible();
  await expect(content(page)).toHaveCount(0);
  // A retry that fails again keeps the message.
  await notice(page).getByRole("button", { name: "Try again" }).click();
  await expect(notice(page)).toHaveCount(1);
  await breakNow();
  await notice(page).getByRole("button", { name: "Try again" }).click();
  await expect(content(page).first()).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await close([section]);
}

async function otherSectionsKeepWorking() {
  const { page, close } = await open(preview, ["AssetTicker", "AssetDiscoverStats", "Hero"]);
  await expect(notice(page)).toHaveCount(3);
  await openPortfolio(page);
  await expect(page.getByRole("heading", { name: "GRAD7" })).toBeVisible();
  await close(["ticker", "hero", "stats"]);
}

async function anotherPageStartsAgain() {
  const { page, breakNow, close } = await open(preview, ["OriginalIndexDetail"]);
  await openPortfolio(page);
  await expect(notice(page)).toBeVisible();
  // Portfolio and launch take the same place in the shell. The failure of one must not stay for the other.
  await goTo(page, "Launch a market");
  await expect(launchName(page)).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await breakNow("CreateView");
  await expect(notice(page)).toBeVisible();
  await breakNow();
  await goTo(page, "Markets");
  await expect(markets(page).first()).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await close(["portfolio", "launch"]);
}

async function failedLaunchReviewCannotLaunch() {
  const { page, breakNow, close } = await open(preview, [], "/launch");
  await composeLaunch(page);
  const launch = page.locator("button[data-fusion-mega]").filter({ hasText: /^Launch portfolio$/ });
  await expect(launch).toBeVisible();
  await breakNow("OriginalIndexLaunchReview");
  await expect(notice(page)).toBeVisible();
  await expect(launch).toHaveCount(0);
  await close(["launch-review"]);
}

/** An identity that is too long for the chain is stored first. When the server refuses it, the review shows the server's
 * text and there is nothing to launch until a new quote has stored it. */
async function refusedIdentityCannotLaunch() {
  const { page, close } = await open(preview, [], "/launch");
  const refusal = "Local metadata storage is full.";
  await page.evaluate((error) => {
    const answer = window.fetch;
    let refused = false;
    window.fetch = async (input, init) => {
      if (input !== "/api/identity" || refused) return answer(input, init);
      refused = true;
      return Response.json({ error }, { status: 400 });
    };
  }, refusal);
  await page.locator("#fusion-create-description").fill("é".repeat(500));
  await composeLaunch(page);
  const launch = page.locator("button[data-fusion-mega]").filter({ hasText: /^Launch portfolio$/ });
  await expect(page.getByText(refusal, { exact: true })).toBeVisible();
  await expect(launch).toBeDisabled();
  await page.getByRole("button", { name: "Refresh launch quote" }).click();
  await expect(launch).toBeEnabled();
  await expect(page.getByText(refusal, { exact: true })).toHaveCount(0);
  await close([]);
}

async function failedBuyReviewCanBeCancelled() {
  const { page, breakNow, close } = await open(preview, ["QuickBuyReviewDialog"]);
  await buyButton(page).click();
  await expect(review(page)).toContainText(REVIEW_FAILED);
  await expect(review(page).getByRole("button", { name: "Confirm buy" })).toHaveCount(0);
  await expect(markets(page).first()).toBeVisible();
  await review(page).getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Quick Buy cancelled before signing.").first()).toBeVisible();
  await expect(review(page)).toHaveCount(0);
  await expect(buyButton(page)).toBeEnabled();
  // The next buy can be reviewed again after a retry, and its alert outlives the list it came from.
  await buyButton(page).click();
  await expect(review(page)).toContainText(REVIEW_FAILED);
  await breakNow();
  await review(page).getByRole("button", { name: "Try again" }).click();
  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  const alerts = page.getByRole("region", { name: "Transaction alerts" });
  await expect(alerts).toBeVisible();
  await breakNow("MarketList");
  await expect(notice(page)).toBeVisible();
  await expect(alerts).toBeVisible();
  await close(["quick-buy-review", "market-list"]);
}

/** No boundary sees a failure outside rendering. It is logged, and the page keeps working. */
async function uncaughtErrorsLeaveThePage() {
  const { page, uncaught, close } = await open(preview);
  await expect(markets(page).first()).toBeVisible();
  await page.evaluate((message) => void setTimeout(() => { throw new Error(message); }), DEFECT);
  await expect.poll(() => uncaught).toEqual([`error: ${DEFECT}`]);
  await page.evaluate((message) => void setTimeout(() => Promise.reject(new Error(message))), DEFECT);
  await expect.poll(() => uncaught.length).toBe(2);
  await expect(markets(page).first()).toBeVisible();
  await goTo(page, "Launch a market");
  await expect(launchName(page)).toBeVisible();
  await close([], [`error: ${DEFECT}`, `unhandledrejection: ${DEFECT}`]);
}

/** An extension that throws when the page listens to it or asks it something leaves the page as it is without a wallet. */
async function walletThrows(wallet: string) {
  const { page, close } = await open(app, [], "/", wallet);
  await expect(navigation(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect wallet" }).first()).toBeVisible();
  await expect(page.getByText(PAGE_FAILED)).toHaveCount(0);
  await close([]);
}

/** After a change to something that is not an address, the previous account must not stay in use. */
async function walletAnnouncesNoAddress() {
  const { page, close } = await open(app, [], "/", `{
    on(name, handler) { if (name === "accountsChanged") window.announceAccounts = handler; }, removeListener() {},
    request: async ({ method }) => method === "eth_chainId" ? "0x7a69" : ["${usdc}"] }`);
  const connected = page.getByRole("button", { name: /0x8335…2913/ });
  await expect(connected.first()).toBeVisible();
  await page.evaluate(() => (window as any).announceAccounts(["nope"]));
  await expect(connected).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Connect wallet" }).first()).toBeVisible();
  await expect(navigation(page)).toBeVisible();
  await close([]);
}

/** What the extension answers to the wallet buttons is shown in its own words, and the button can be used again. */
async function walletRefusesToConnect() {
  const { page, close } = await open(app);
  const connect = navigation(page).getByRole("button", { name: "Connect wallet" });
  const shows = async (message: string | RegExp) => {
    await connect.click();
    await expect(page.getByRole("status").filter({ hasText: message })).toBeVisible();
    await expect(connect).toBeEnabled();
  };
  await shows("Open this app in a wallet browser, or install an Ethereum wallet extension.");
  await page.addInitScript(`window.ethereum = { on() {}, removeListener() {}, async request({ method }) {
    if (method === "eth_requestAccounts") throw { code: 4001, message: "User rejected the request." };
    return method === "eth_chainId" ? "0x7a69" : []; } };`);
  await page.reload();
  await shows("User rejected the request.");
  await page.addInitScript(`window.ethereum.request = async ({ method }) => method === "eth_chainId" ? "0x7a69"
    : method === "eth_requestAccounts" ? ["nope"] : [];`);
  await page.reload();
  await shows("invalid address");
  await close([]);
}

/** A refused connection is a message, and a wallet action that fails unexpectedly is logged. Its button works again. */
async function walletActionsFail() {
  const { page, close } = await open(combined);
  const logged: string[] = [];
  page.on("console", (message) => { if (message.text().includes('"wallet.action.defect"')) logged.push(JSON.parse(message.text()).action); });
  await page.addInitScript(`window.fixtureWallet = { async connect() { throw new Error("${DEFECT}"); } };`);
  await page.reload();
  const connect = navigation(page).getByRole("button", { name: "Connect wallet" });
  await connect.click();
  await expect.poll(() => page.evaluate(() => (window as any).notices)).toEqual(["Unable to connect your wallet."]);
  await expect(connect).toBeEnabled();
  assert.deepEqual(logged, []);

  await page.addInitScript(`{ const fail = async () => { throw new Error("${DEFECT}"); };
    window.fixtureWallet = { isConnected: true, address: "${address("5")}", accounts: ["${address("5")}", "${address("6")}"],
      selectAccount: fail, requestAccounts: fail }; }`);
  await page.reload();
  await page.locator("#markets").getByRole("button", { name: "Favorites" }).click();
  await page.getByRole("combobox", { name: "Active account" }).selectOption(address("6"));
  await expect.poll(() => logged).toEqual(["select-account"]);
  const switchAccount = page.getByRole("button", { name: "Switch account" });
  await switchAccount.click();
  await expect.poll(() => logged).toEqual(["select-account", "request-accounts"]);
  await expect(switchAccount).toBeEnabled();
  await expect(navigation(page)).toBeVisible();
  await close([]);
}

/** A console that an extension replaced can throw, and then the read can't even report its failure. The retry still ends. */
async function retryFailsUnexpectedly() {
  const { page, close } = await open(combined);
  const logged: string[] = [];
  page.on("console", (message) => { if (message.text().includes('"shell.refresh.defect"')) logged.push(JSON.parse(message.text()).error.message); });
  await page.addInitScript(`window.fixtureBackend = { loadShell: async () => ({ kind: "error", error: { code: "READ_FAILED", message: "${DEFECT}" } }) };`);
  await page.reload();
  const retry = page.locator("[data-fusion-notice]").filter({ hasText: "Couldn’t load on-chain data" }).getByRole("button", { name: "Try again" });
  await expect(retry).toBeEnabled();
  await page.evaluate((message) => {
    const write = console.error;
    console.error = (line: string) => { if (line.includes('"shell.read.')) throw new Error(message); write(line); };
  }, DEFECT);
  await retry.click();
  await expect.poll(() => logged).toEqual([DEFECT]);
  await expect(retry).toBeEnabled();
  await expect(navigation(page)).toBeVisible();
  await close([]);
}

/** A refused copy leaves the address as it is and selects the transaction hash. When that fails too, it is logged. */
async function copyButtonsFail() {
  const { page, close } = await open(preview);
  const logged: string[] = [];
  page.on("console", (message) => { if (message.text().includes('"clipboard.')) logged.push(JSON.parse(message.text()).event); });
  await page.evaluate(`window.copyRefused = true;
    Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) {
      if (window.copyRefused) throw new Error("${DEFECT}");
      window.copiedText = text;
    } } });`);
  const allowCopy = () => page.evaluate(() => void Object.assign(window, { copyRefused: false }));
  const copiedText = () => page.evaluate(() => (window as any).copiedText);

  await buyButton(page).click();
  const copyAddress = review(page).getByRole("button", { name: /^Copy address 0x/ });
  await copyAddress.click();
  await expect.poll(() => logged).toEqual(["clipboard.write.failed"]);
  await expect(review(page).getByText("Address copied")).toHaveCount(0);
  await allowCopy();
  await copyAddress.click();
  await expect(review(page).getByText("Address copied")).toHaveCount(1);
  assert.equal(`Copy address ${await copiedText()}`, await copyAddress.getAttribute("aria-label"));

  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  // The approval has an alert of its own, which can still be there when the buy's alert appears.
  const alert = page.getByRole("region", { name: "Transaction alerts" }).getByRole("article", { name: /^Quick Buy / });
  const copyHash = alert.getByRole("button", { name: "Copy transaction hash" });
  const hash = await alert.getByLabel("Transaction hash", { exact: true }).textContent();
  await page.evaluate(() => void Object.assign(window, { copyRefused: true }));
  await copyHash.click();
  await expect.poll(() => page.evaluate(() => String(window.getSelection()))).toBe(hash);
  await expect(copyHash).toHaveText("Copy");
  await page.evaluate((message) => { window.getSelection = () => { throw new Error(message); }; }, DEFECT);
  await copyHash.click();
  await expect.poll(() => logged.at(-1)).toBe("clipboard.copy.defect");
  await allowCopy();
  await copyHash.click();
  await expect(copyHash).toHaveText("Copied");
  assert.equal(await copiedText(), hash);
  await close([]);
}

const IMAGE_FAILED = "Upload failed. Try again.";
const pickImage = (page: Page, input: string) => page.locator(input).setInputFiles({ name: "logo.png", mimeType: "image/png",
  buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") });

/** An image the browser can't read is a message, the form keeps the image it had, and the next pick works. */
async function imageIsUnreadable(contents: string, input: string) {
  const { page, close } = await open(contents, [], "/launch");
  const logged: string[] = [];
  page.on("console", (message) => { if (message.text().includes('"launch.image.')) logged.push(JSON.parse(message.text()).event); });
  await page.evaluate(`{ const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (file) {
      if (!window.imageUnreadable) return read.call(this, file);
      Object.defineProperty(this, "error", { value: new DOMException("${DEFECT}", "NotReadableError") });
      setTimeout(() => this.dispatchEvent(new ProgressEvent("error")));
    }; }`);
  const setUnreadable = (value: boolean) => page.evaluate((next) => void Object.assign(window, { imageUnreadable: next }), value);
  const shown = page.locator(`label[for="${input.slice(1)}"] img`);

  await setUnreadable(true);
  await pickImage(page, input);
  await expect(page.getByText(IMAGE_FAILED)).toBeVisible();
  await expect(shown).toHaveCount(0);
  await setUnreadable(false);
  await pickImage(page, input);
  await expect(shown).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(page.getByText(IMAGE_FAILED)).toHaveCount(0);
  await setUnreadable(true);
  await pickImage(page, input);
  await expect(page.getByText(IMAGE_FAILED)).toBeVisible();
  await expect(shown).toHaveCount(1);
  assert.deepEqual(logged, ["launch.image.unreadable", "launch.image.unreadable"]);
  await close([]);
}

/** An upload answers its expected failures with a result. One that rejects must not stay at "Uploading". */
async function imageUploadFailsUnexpectedly() {
  const { page, close } = await open(combined);
  const logged: string[] = [];
  page.on("console", (message) => { if (message.text().includes('"launch.image.defect"')) logged.push(JSON.parse(message.text()).error.message); });
  await page.addInitScript(`window.fixturePort = { async uploadImage() { throw new Error("${DEFECT}"); } };`);
  await page.goto(origin + "/launch");
  await pickImage(page, "#combined-launch-image");
  await expect(page.getByText(IMAGE_FAILED)).toBeVisible();
  await expect(page.locator('label[for="combined-launch-image"]').first()).toHaveText("Choose image");
  assert.deepEqual(logged, [DEFECT]);
  await close([]);
}

/** A saved value that can't be shown is replaced by its default.The other one is kept, and the list keeps working. */
async function savedSettingsAreDamaged() {
  const { page, close } = await open(preview);
  const invalid: string[] = [];
  page.on("console", (message) => { if (message.text().includes('"settings.invalid"')) invalid.push(JSON.parse(message.text()).field); });
  await expect(buyButton(page)).toContainText("10");
  await page.evaluate(() => localStorage.setItem("fusion.quickbuy", JSON.stringify({ amount: { damaged: true }, slippage: "2" })));
  await page.reload();
  await expect(markets(page).first()).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await buyButton(page).click();
  await expect(review(page)).toContainText("10 USDC");
  await expect(review(page)).toContainText("2%");
  assert.deepEqual([...new Set(invalid)], ["amount"]);
  await close([]);
}

/** What a browser that blocks all cookies does. The error differs from `DEFECT`, so a section that fails on it is reported. */
const blockStorage = (page: Page) => page.addInitScript(() => {
  for (const name of ["localStorage", "sessionStorage"])
    Object.defineProperty(window, name, { get() { throw new DOMException("denied", "SecurityError"); } });
});

/** Without storage the page works with its defaults, and what the visitor changes lasts for the visit. */
async function storageIsBlocked() {
  const { page, close } = await open(preview);
  await blockStorage(page);
  await page.reload();
  await expect(markets(page).first()).toBeVisible();
  await expect(buyButton(page)).toContainText("10");
  await buyButton(page).click();
  await expect(review(page)).toContainText("10 USDC");
  await review(page).getByRole("button", { name: "Cancel" }).click();
  await goTo(page, "Launch a market");
  await launchName(page).fill("Mix");
  await expect(launchName(page)).toHaveValue("Mix");
  await expect(page.getByText(DRAFT_NOT_SAVED)).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await close([]);
}

/** The combined launch reads its draft while it renders. */
async function combinedLaunchWithoutStorage() {
  const { page, close } = await open(combined, [], "/launch");
  await expect(launchName(page)).toBeVisible();
  await expect(page.getByText(DRAFT_NOT_SAVED)).toHaveCount(0);
  await blockStorage(page);
  await page.reload();
  await launchName(page).fill("Robot");
  await expect(launchName(page)).toHaveValue("Robot");
  await expect(page.getByText(DRAFT_NOT_SAVED)).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await close([]);
}

/** A deployment the app can't use stops the start with the usual message, and a retry starts the app once it is usable. */
async function deploymentIsRefused(manifest: object) {
  const { page, close } = await open(app);
  await expect(navigation(page)).toBeVisible();
  let served: object = { configured: true, manifest };
  await page.route("**/api/config", (route) => route.fulfill({ json: served }));
  await page.reload();
  await expect(page.getByRole("alert").filter({ hasText: START_FAILED })).toBeVisible();
  await expect(page.getByText(PAGE_FAILED)).toHaveCount(0);
  served = deployment;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(navigation(page)).toBeVisible();
  await expect(page.getByText(START_FAILED)).toHaveCount(0);
  await close([]);
}

/** A shell that fails leaves the full-page message. `section` tells which boundary caught it. */
async function shellFails(component: string, section: string) {
  const { page, breakNow, close } = await open(app, [component]);
  await expect(page.getByRole("alert").filter({ hasText: PAGE_FAILED })).toBeVisible();
  await breakNow();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(navigation(page)).toBeVisible();
  await expect(page.getByText(PAGE_FAILED)).toHaveCount(0);
  await close([section]);
}

/** What Next.js shows when a failure is outside the app: the same screen, and a retry that loads the document again. */
async function documentFails(contents: string, section: string) {
  const { page, close }: Opened = await open(contents);
  await expect(page.getByRole("alert").filter({ hasText: PAGE_FAILED })).toBeVisible();
  const loaded = page.waitForEvent("load");
  await page.getByRole("button", { name: "Try again" }).click();
  await loaded;
  await expect(page.getByText(PAGE_FAILED)).toBeVisible();
  await close([section]);
}

/** Every shortcut reaches its place from another page, and none of them acts while typing. */
async function shortcutsReachEveryList() {
  const { page, close } = await open(preview);
  const press = (key: string) => page.keyboard.press(key);
  const tab = (name: string) => page.locator("#markets").getByRole("button", { name, exact: true });
  const search = page.locator("#markets input[data-fusion-search]");
  await expect(markets(page).first()).toBeVisible();
  await press("ArrowDown");
  await expect(markets(page).nth(0).getByRole("button").first()).toBeFocused();
  await press("ArrowDown");
  await expect(markets(page).nth(1).getByRole("button").first()).toBeFocused();
  await press("Enter");
  await expect(page.getByRole("heading", { name: "Vault backing" })).toBeVisible();
  await press("f");
  await expect(tab("Favorites")).toHaveAttribute("aria-pressed", "true");
  await press("l");
  await expect(launchName(page)).toBeVisible();
  await press("m");
  await expect(page.locator("#markets")).toBeInViewport();
  await press("l");
  await expect(launchName(page)).toBeVisible();
  await press("h");
  await expect(tab("My holdings")).toHaveAttribute("aria-pressed", "true");
  await press("l");
  await press("/");
  await expect(tab("All")).toHaveAttribute("aria-pressed", "true");
  await expect(search).toBeFocused();
  await page.keyboard.type("fhl?");
  await expect(search).toHaveValue("fhl?");
  await press("Escape");
  await press("?");
  await expect(page.getByRole("dialog", { name: "Shortcuts" })).toBeVisible();
  await press("h");
  await expect(tab("All")).toHaveAttribute("aria-pressed", "true");
  await press("Escape");
  await expect(page.getByRole("dialog", { name: "Shortcuts" })).toHaveCount(0);
  // The same physical keys with a Hebrew layout active.
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "כ", code: "KeyF" })));
  await expect(tab("Favorites")).toHaveAttribute("aria-pressed", "true");
  await close([]);
}

/** Scrolls far down the list. It may still be loading or returning to where it was, so this repeats until it holds. */
const scrollFar = (page: Page) => expect.poll(() => page.evaluate(() => {
  const held = window.scrollY > 2000;
  window.scrollTo({ top: 2500, behavior: "instant" });
  return held;
})).toBe(true);

/** The ticker, title and toolbar stay in view while the list scrolls, and a new search shows its results from the start. */
async function marketBarFloats() {
  const { page, close } = await open(preview);
  const search = page.locator("#markets input[data-fusion-search]"), title = page.locator("#markets-title");
  await expect(markets(page).first()).toBeVisible();
  for (const [width, height] of [[1280, 844], [1024, 768], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await scrollFar(page);
    await expect(search).toBeInViewport({ ratio: 1 });
    if (width > 390) {
      await expect(title).toBeInViewport({ ratio: 1 });
      // The ticker, title, toolbar and navigation share the top without covering each other.
      const [ticker, heading, toolbar, menu] = await page.evaluate(() =>
        ["[data-fusion-ticker]", "#markets [data-fusion-slides=title]", "[data-fusion-marketbar]", "nav[aria-label='Quick menu']"].map((part) => {
          const { top, bottom } = document.querySelector(part)?.getBoundingClientRect() ?? { top: NaN, bottom: NaN };
          return { top, bottom };
        }));
      assert.deepEqual([ticker.top, heading.top, toolbar.top], [0, ticker.bottom, heading.bottom]);
      assert(menu.top >= ticker.bottom, "the navigation starts below the ticker");
    }
    // The first arrow press picks a market that the bar doesn't cover.
    await press(page, "ArrowDown");
    const covered = await page.evaluate(() => (document.activeElement?.closest("li")?.getBoundingClientRect().top ?? 0)
      - (document.querySelector("[data-fusion-marketbar]")?.getBoundingClientRect().bottom ?? 0));
    assert(covered >= -1, `the focused market is ${-covered}px under the bar`);
    // Enough results to scroll through, so an old position would hide the first ones.
    await search.fill("a");
    await expect(page.locator("#markets").getByText("“a”")).toBeVisible();
    await expect(markets(page).first()).toBeInViewport();
    await search.fill("");
    await expect(page.locator("#markets").getByText("“a”")).toHaveCount(0);
    await expect(markets(page).first()).toBeVisible();
  }
  await close([]);
}
const press = (page: Page, key: string) => page.keyboard.press(key);

/** Resting on a market opens what it holds, one market at a time and without moving the rows further down. */
async function rowsOpenOnHover() {
  const { page, close } = await open(preview);
  const row = (i: number) => markets(page).nth(i), details = page.locator("#markets [data-fusion-reveal=open]");
  const top = async (i: number) => Math.round((await row(i).boundingBox())?.y ?? 0);
  const rest = async (i: number) => {
    const box = await row(i).boundingBox();
    assert(box);
    await page.mouse.move(box.x + 500, box.y + 30, { steps: 3 });
  };
  await expect(row(0)).toBeVisible();
  const closed = await top(4);
  await rest(1);
  await expect(row(1).getByRole("list", { name: "Inside this market" }).getByRole("listitem").first()).toContainText("%");
  await expect(row(1).getByText("Contract", { exact: true })).toBeVisible();
  await expect.poll(() => top(4)).toBeGreaterThan(closed + 30);
  await rest(2);
  await expect(row(2).locator("[data-fusion-reveal=open]")).toBeVisible();
  await expect(details).toHaveCount(1);
  await page.mouse.move(2, 2);
  await expect(details).toHaveCount(0);
  await expect.poll(() => top(4)).toBe(closed);
  // Keyboard focus opens a row as well.
  await page.keyboard.press("ArrowDown");
  await expect(row(0).locator("[data-fusion-reveal=open]")).toBeVisible();
  // A card grows over its neighbours, which stay where they are, and its Buy button pops on its own hover.
  await page.getByRole("button", { name: "Grid", exact: true }).click();
  await expect(details).toHaveCount(0);
  // Measured from the page's top, because reaching a card can scroll the page.
  const places = () => page.evaluate(() => [...document.querySelectorAll("#markets [data-row-key]")].slice(0, 8)
    .map((card) => { const { x, y, height } = card.getBoundingClientRect(); return [x, y + window.scrollY, height].map(Math.round); }));
  const before = await places();
  // On the corner of its picture: the middle of the card is the Buy button.
  await row(1).hover({ position: { x: 20, y: 20 } });
  await expect(row(1).getByRole("list", { name: "Inside this market" }).getByRole("listitem").first()).toContainText("%");
  await expect(row(1).locator("[data-fusion-card=open]")).toHaveCSS("scale", "1.05");
  assert.deepEqual(await places(), before);
  const buy = row(1).locator("[data-fusion-qb]");
  await expect(buy).toHaveCSS("scale", "none");
  await buy.hover();
  await expect(buy).toHaveCSS("scale", "1.08");
  await expect(details).toHaveCount(1);
  await close([]);
}

/** The names and images of what a market holds are loaded before it opens, so opening one waits for nothing. */
async function detailsAreReady() {
  const { page, close } = await open(preview);
  // The fifth market holds these two stocks. Their logos arrive without any market being opened.
  const stocks = { NVDA: "0xb20000000000000000000078ee7ce2fe4908108c", TSLA: "0xb2000000000000000000001e800a7f5189430cd0" };
  const names = Object.keys(stocks), logos = Object.values(stocks).map((stock) => `${origin}/cstocks/${stockLogos[stock]}.png`);
  await expect.poll(() => page.evaluate(() => performance.getEntriesByType("resource").map(({ name }) => name)))
    .toEqual(expect.arrayContaining(logos));
  for (const view of ["List", "Grid"]) {
    await page.mouse.move(2, 2);
    await page.getByRole("button", { name: view, exact: true }).click();
    await expect(page.locator("#markets [data-fusion-reveal]")).toHaveCount(0);
    const market = markets(page).nth(4), key = await market.getAttribute("data-row-key");
    // What its details hold in the moment they are added, before anything could have arrived.
    const first = page.evaluate((row) => new Promise<{ text: string; images: string[] }>((done) => {
      new MutationObserver((_, observer) => {
        const details = document.querySelector(`#markets [data-row-key="${row}"] [data-fusion-reveal=open] ul`);
        if (!details) return;
        observer.disconnect();
        done({ text: details.textContent ?? "", images: [...details.querySelectorAll("img")].map((image) => image.src) });
      }).observe(document.body, { childList: true, subtree: true });
    }), key);
    await market.hover({ position: { x: 20, y: 20 } });
    const { text, images } = await first;
    for (const name of names) assert(text.includes(name), `${view}: ${name} is named in "${text}"`);
    assert.deepEqual(images, logos, `${view}: the logos are there`);
  }
  await close([]);
}

/** Pages and tabs slide in from their side while the shell stays put, and nothing done during a slide is lost. */
async function pagesSlide() {
  const { page, close } = await open(preview);
  // Each slide sets this attribute once, so none is missed however short it is.
  await page.evaluate(() => {
    const seen: string[] = Object.assign(window, { slides: [] as string[] }).slides, root = document.documentElement;
    const start = document.startViewTransition.bind(document);
    document.startViewTransition = (update) => {
      seen.push(`${root.dataset.fusionSlide} ${root.style.getPropertyValue("--fusion-slide")}`);
      return start(update as ViewTransitionUpdateCallback);
    };
  });
  const slides = () => page.evaluate(() => (window as unknown as { slides: string[] }).slides.splice(0));
  const settled = () => expect(page.locator("html[data-fusion-slide]")).toHaveCount(0);
  await expect(markets(page).first()).toBeVisible();
  await scrollFar(page);
  // The list notes its position once per frame.
  const left = await page.evaluate(() => new Promise<number>((done) =>
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => done(window.scrollY), 50)))));
  // From far down the list, a page still opens at its top. Going back returns to the same place.
  await press(page, "l");
  await expect.poll(slides).toEqual(["page 1"]);
  await expect(launchName(page)).toBeVisible();
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await settled();
  await press(page, "m");
  await expect.poll(slides).toEqual(["page -1"]);
  await settled();
  await expect(markets(page).first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(left - 400);
  await press(page, "f");
  await expect.poll(slides).toEqual(["list 1"]);
  await settled();
  // The browser's own back and forward buttons slide too.
  await page.goBack();
  await expect.poll(slides).toEqual(["page 1"]);
  await expect(launchName(page)).toBeVisible();
  // Keys pressed in the middle of a slide are followed in order, and the last one wins.
  for (const key of ["m", "l", "h", "l", "m", "f"]) await press(page, key);
  await expect(page.locator("#markets").getByRole("button", { name: "Favorites", exact: true })).toHaveAttribute("aria-pressed", "true");
  await settled();
  await slides();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await press(page, "l");
  await expect(launchName(page)).toBeVisible();
  assert.deepEqual(await slides(), []);
  await close([]);
}

const cases: Record<string, () => Promise<void>> = {
  "shortcuts": shortcutsReachEveryList,
  "market bar": marketBarFloats,
  "row details": rowsOpenOnHover,
  "row details are ready": detailsAreReady,
  "page slides": pagesSlide,
  "ticker": () => failsInPlace("AssetTicker", "ticker", (page) => page.getByLabel("Latest markets", { exact: true })),
  "stats": () => failsInPlace("AssetDiscoverStats", "stats", (page) => page.locator("[data-fusion-vault-total]")),
  "hero": () => failsInPlace("Hero", "hero", (page) => page.locator("[data-fusion-hero]")),
  "discover": () => failsInPlace("DiscoverView", "discover", markets),
  "market list": () => failsInPlace("MarketList", "market-list", markets),
  "launch": () => failsInPlace("CreateView", "launch", launchName, { pathname: "/launch" }),
  "launch review": () => failsInPlace("OriginalIndexLaunchReview", "launch-review",
    (page) => page.locator("button[data-fusion-mega]").filter({ hasText: /^Launch portfolio$/ }), { pathname: "/launch", act: composeLaunch }),
  "portfolio": () => failsInPlace("OriginalIndexDetail", "portfolio",
    (page) => page.getByRole("heading", { name: "GRAD7" }), { act: openPortfolio }),
  "other sections keep working": otherSectionsKeepWorking,
  "another page starts again": anotherPageStartsAgain,
  "a failed launch review cannot launch": failedLaunchReviewCannotLaunch,
  "a refused identity cannot launch": refusedIdentityCannotLaunch,
  "a failed buy review can be cancelled": failedBuyReviewCanBeCancelled,
  "uncaught errors leave the page": uncaughtErrorsLeaveThePage,
  "wallet refuses listeners": () => walletThrows(`{ on() { throw new Error("${DEFECT}"); }, removeListener() {}, request: async () => [] }`),
  "wallet refuses requests": () => walletThrows(`{ on() {}, removeListener() {}, request() { throw new Error("${DEFECT}"); } }`),
  "wallet without a request function": () => walletThrows("{}"),
  "wallet announces no address": walletAnnouncesNoAddress,
  "wallet refuses to connect": walletRefusesToConnect,
  "wallet refuses the session of a transaction": () => walletRefusesTransactions(REFUSALS.prepareQuickBuy),
  "wallet refuses to sign": () => walletRefusesTransactions(REFUSALS.signer),
  "wallet actions fail": walletActionsFail,
  "a retry fails unexpectedly": retryFailsUnexpectedly,
  "an asset check fails unexpectedly": assetCheckFailsUnexpectedly,
  "transaction buttons fail unexpectedly": transactionButtonsFailUnexpectedly,
  "copy buttons fail": copyButtonsFail,
  "an image can't be read": () => imageIsUnreadable(preview, "#launch-image"),
  "an image can't be read for a combined launch": () => imageIsUnreadable(combined, "#combined-launch-image"),
  "an image upload fails unexpectedly": imageUploadFailsUnexpectedly,
  "saved settings are damaged": savedSettingsAreDamaged,
  "storage is blocked": storageIsBlocked,
  "storage is blocked for a combined launch": combinedLaunchWithoutStorage,
  "deployment without contracts": () => deploymentIsRefused(incomplete),
  "native deployment": () => deploymentIsRefused(native),
  "shell": () => shellFails("FusionView", "shell"),
  "app": () => shellFails("QuickBuyAlerts", "app"),
  "page outside the app": () => documentFails(pageError, "page"),
  "layout": () => documentFails(layoutError, "layout"),
};
const failures: string[] = [];
const waiting = Object.entries(cases);
try {
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [name, run] = next;
      try { await run(); } catch (error) { failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }));
} finally {
  await browser.close();
}
assert.deepEqual(failures, []);
console.log(`Passed ${Object.keys(cases).length} UI fault cases: sections, dialogs, shell and document fail in place and recover.`);

/** The launch picker's virtualized table, scrolled from end to end over rows of very different widths.
 * A row's height must not depend on which other rows are rendered: when it did, the phone layout re-measured and
 * re-sliced without settling until React stopped it (error #185). Needs no running app and no network. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { chromium, type Page } from "@playwright/test";
import { assetRowSchema, none, some, type AssetRow } from "@fusion/catalog-contracts";
import { frontend } from "../helpers/paths.cts";

const ROWS = 96;
const SCROLL_STEP_PX = 225;
/** Far more steps than one direction needs; reaching it means the list stopped making progress. */
const MAX_STEPS = 200;
/** Ranks deep in the catalog need five digits. */
const START_ROW = 12_000;
const origin = "https://picker.test";
const now = Date.UTC(2027, 0, 1);

const SYMBOLS = ["A", "MOONSHOT", "LONGERSYMBOL", "代币"];
const NAMES = ["A", "Short name", "A considerably longer token name that has to be cut off"];
const WIDE = { symbol: "AVERYLONGTICKERWITHOUTSPACES", name: "Unbroken".repeat(6) };
const PRICES = ["1", "0.00000001234", "12.3456", "9876.5432"];
const missing = { status: "unavailable", reason: "not-reported" } as const;

function fixtureRow(index: number): AssetRow {
  const context = { source: "clanker", fetchedAtMs: now, measuredAtMs: some(now), block: none(), derivation: { kind: "reported" } };
  const priced = index % 5 !== 0;
  const basis = { currency: "USD", basis: "market-price", valuationMethod: "fixture" };
  return assetRowSchema.parse({
    identity: { chainId: 8453, address: "0x" + (index + 1).toString(16).padStart(40, "0") },
    execution: { kind: "source-chain" },
    classification: "token",
    provenance: ["clanker"],
    pairType: index % 3 ? "WETH" : "OTHER",
    metadata: {
      // Wide rows are sparse, so they enter and leave the rendered slice while scrolling.
      ...(index % 17 === 0 ? WIDE : { symbol: SYMBOLS[index % 4], name: NAMES[index % 3] }),
      image: none(), creator: none(), createdAtMs: none(),
    },
    valuation: { primary: priced ? { status: "available", context, value: { ...basis, amount: PRICES[index % 4] } } : missing, alternatives: [] },
    returns: {
      "1h": missing, "4h": missing, "12h": missing,
      "24h": priced ? { status: "available", context, value: { ...basis, amount: index % 2 ? "12345.67" : "-3.2", unit: "percentage-points",
        windowHours: 24, coverage: "partial", interval: some({ startMs: now - 5 * 3_600_000, endMs: now, coverage: "partial" }) } } : missing,
    },
    supplyValue: priced ? { status: "available", context, value: { basis: "provider-reported-unknown-supply", amount: "123456789", currency: "USD" } } : missing,
    volume24h: missing,
    holders: missing,
    // Blocked rows spell out their reason, which is the widest text of an otherwise short row.
    capabilities: index % 11 === 4 ? { status: "unavailable", deploymentId: "fixture", reason: "route-unavailable" }
      : { status: "unverified", deploymentId: "fixture" },
    extension: { kind: "none" },
  });
}
const rows = Array.from({ length: ROWS }, (_, index) => fixtureRow(index));
const retained = { address: "0x" + "f".repeat(40), ...WIDE };

const script = await build({
  stdin: { resolveDir: frontend, loader: "tsx", contents: `
    import { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { emptyAssetView } from "./src/fusion/assets/store";
    import { AssetPickerTable } from "./src/fusion/create/AssetPickerTable";
    import { FUSION_CSS } from "./src/fusion/design/skinCss";
    import { createFormat } from "./src/fusion/shell/format";
    import messages from "./src/fusion/i18n.json";
    const { rows, retained, startRow } = window.fixture;
    const t = (key, params) => Object.entries(params ?? {})
      .reduce((text, [name, value]) => text.replaceAll("{" + name + "}", String(value)), messages.en[key] ?? key);
    const ui = { t, zh: false, f: createFormat(false, t), upText: "text-up", downText: "text-down" };
    const data = { ...emptyAssetView, state: { status: "ready" }, startRow };
    const loaded = rows.map((row) => ({ kind: "row", row }));
    const draft = [{ kind: "retained", asset: retained }, loaded[0]];
    function Picker() {
      const [selected, setSelected] = useState(new Set());
      const toggle = (address) => setSelected((current) => {
        const next = new Set(current), key = address.toLowerCase();
        if (!next.delete(key)) next.add(key);
        return next;
      });
      const shared = { ui, selected, full: false, toggle, blocked: () => undefined, loading: false, emptyLabel: "" };
      return <div data-skin="fusion" style={{ "--fusion-type": 1, padding: 16 }}>
        <style>{FUSION_CSS}</style>
        <AssetPickerTable {...shared} rows={loaded} list={{ kind: "infinite", data, resetKey: "clanker" }} label="Assets" />
        <AssetPickerTable {...shared} rows={draft} list={{ kind: "local" }} label="Selected" />
      </div>;
    }
    createRoot(document.querySelector("main")).render(<Picker />);` },
  tsconfig: path.join(frontend, "tsconfig.json"),
  bundle: true, platform: "browser", format: "iife", jsx: "automatic", target: "es2022", write: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
// The application's own Tailwind configuration: text sizes and breakpoints decide the geometry under test.
const { stdout: css } = await promisify(execFile)(process.execPath,
  [path.join(frontend, "node_modules/tailwindcss/lib/cli.js"), "--input", "app/globals.css", "--config", "tailwind.config.ts"],
  { cwd: frontend, maxBuffer: 4 * 1024 * 1024 });

/** What one pass over the whole list saw. */
interface Sweep {
  /** Distinct heights of each row, by address. */
  heights: Record<string, number[]>;
  /** Row content reaching past its row, and scroller content wider than the scroller. */
  clipped: string[];
  maxRendered: number;
  lastRank: string;
}

/** Scrolls to the end and back in steps well below the visible height, reading the settled layout after each. */
async function sweep(page: Page): Promise<Sweep> {
  return page.getByLabel("Assets", { exact: true }).evaluate(async (scroller, { stepPx, maxSteps }) => {
    const heights: Record<string, number[]> = {}, clipped = new Set<string>();
    let maxRendered = 0, lastRank = "";
    for (const direction of [1, -1]) {
      for (let step = 0; ; step++) {
        if (step >= maxSteps) throw new Error(`Scrolling ${direction === 1 ? "down" : "up"} stalled at ${scroller.scrollTop}px`);
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const rendered = [...scroller.querySelectorAll<HTMLElement>("[data-row-key]")];
        if (!rendered.length) return { heights, clipped: [...clipped], maxRendered, lastRank };
        maxRendered = Math.max(maxRendered, rendered.length);
        if (scroller.scrollWidth > scroller.clientWidth) clipped.add(`scroller ${scroller.scrollWidth} > ${scroller.clientWidth}`);
        for (const row of rendered) {
          const box = row.getBoundingClientRect(), key = row.dataset.rowKey ?? "";
          const seen = (heights[key] ??= []);
          if (!seen.some((height) => Math.abs(height - box.height) <= 0.5)) seen.push(box.height);
          for (const element of row.querySelectorAll("*:not(.sr-only)"))
            if (element.getBoundingClientRect().right > box.right + 0.5) clipped.add(`${key}: ${element.textContent}`);
        }
        const before = scroller.scrollTop;
        if (direction === 1) lastRank = rendered.at(-1)?.querySelector("td")?.textContent?.trim() ?? "";
        scroller.scrollTop = before + direction * stepPx;
        if (scroller.scrollTop === before) break;
      }
    }
    return { heights, clipped: [...clipped], maxRendered, lastRank };
  }, { stepPx: SCROLL_STEP_PX, maxSteps: MAX_STEPS });
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
  for (const viewport of [{ width: 390, height: 900 }, { width: 320, height: 700 }, { width: 1440, height: 1000 }]) {
    const phone = viewport.width < 640, at = `${viewport.width}px`;
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/app.js") return route.fulfill({ contentType: "text/javascript", body: script.outputFiles[0].text });
      if (/^\/fonts\/[\w.-]+\.woff2$/.test(pathname)) return route.fulfill({ path: path.join(frontend, "public", pathname) });
      if (pathname !== "/") return route.abort();
      return route.fulfill({ contentType: "text/html",
        body: `<!doctype html><style>${css}</style><main></main><script src="/app.js"></script>` });
    });
    await page.addInitScript((fixture) => Object.assign(window, { fixture }), { rows, retained, startRow: START_ROW });
    await page.goto(origin);
    await page.evaluate(() => document.fonts.ready);

    const seen = await sweep(page);
    assert.deepEqual(errors, [], `${at}: scrolling settles`);
    assert.equal(Object.keys(seen.heights).length, ROWS, `${at}: every row was rendered`);
    assert.equal(seen.lastRank, String(START_ROW + ROWS), `${at}: the end is reachable`);
    assert(seen.maxRendered < ROWS / 2, `${at}: only rows near the viewport are rendered`);
    assert.deepEqual(seen.clipped, [], `${at}: nothing is cut off at the side`);
    if (phone) assert.deepEqual(Object.entries(seen.heights).filter(([, heights]) => heights.length > 1), [],
      `${at}: a row keeps its height whichever rows surround it`);

    const list = page.getByLabel("Assets", { exact: true });
    assert.equal(await list.locator("th:visible").count(), phone ? 2 : 6, `${at}: columns`);
    const open = list.locator(`[data-row-key="${rows[1].identity.address}"]`);
    await open.click();
    assert.equal(await open.getAttribute("aria-selected"), "true", `${at}: a row can be picked`);
    const blocked = list.locator(`[data-row-key="${rows[4].identity.address}"]`);
    // Forced: Playwright would otherwise wait for the disabled row to become enabled.
    await blocked.click({ force: true });
    assert.equal(await blocked.getAttribute("aria-selected"), "false", `${at}: a blocked row cannot`);
    assert(await blocked.getByText("Not verified yet. Can't be added to a basket").isVisible(), `${at}: the reason is shown`);

    // A choice without a current row sits in the same columns as one with a row.
    const draft = page.getByLabel("Selected", { exact: true });
    assert(await draft.getByText("Figures aren't available for this asset right now.").filter({ visible: true }).isVisible(), at);
    assert(await draft.evaluate((element) => element.scrollWidth <= element.clientWidth), `${at}: selected rows fit`);
    const widths = await draft.locator("[data-row-key] td:nth-child(2)").evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
    assert.equal(widths.length, 2);
    assert(Math.abs(widths[0] - widths[1]) <= 0.5, `${at}: asset cells line up`);
    if (process.env.EVIDENCE_DIR) await page.screenshot({ path: path.join(process.env.EVIDENCE_DIR, `picker-${viewport.width}.png`) });
    assert.deepEqual(errors, [], at);
    await page.close();
  }
  console.log("PASS: the picker table settles while scrolling on phones and desktop, and nothing is cut off");
} finally {
  await browser.close();
}

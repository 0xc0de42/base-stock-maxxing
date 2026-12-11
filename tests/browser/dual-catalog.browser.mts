import { browserPage } from "../helpers/browser-runtime.cts";
import { arrayValue } from "../helpers/assert-values.cts";
// Actual FusionView; mocked read-only runtime and public catalog pages. No wallet, RPC or transaction is used.
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { frontend, frontendRequire } from "../helpers/paths.cts";
const postcss = frontendRequire("postcss"),
  tailwindcss = frontendRequire("tailwindcss");
import { chromium, expect } from "@playwright/test";
import { err, none, ok, some, type CatalogSource, type CatalogRow } from "@fusion/catalog-contracts";
import { createCatalogHandler, createCatalogService } from "../../backend/src/catalog/service.ts";
import type { Candidate, ProviderRead } from "../../backend/src/catalog/providers.ts";

const root = frontend;
const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const entry = `
import React,{useEffect,useMemo,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {FusionView} from ${JSON.stringify(path.join(root, "src/fusion/FusionView.tsx"))};
import messages from ${JSON.stringify(path.join(root, "src/fusion/i18n.json"))};
const address=n=>'0x'+n.toString(16).padStart(40,'0');
const block={number:100,hash:'0x'+'11'.repeat(32),timestamp:Math.floor(Date.now()/1000)};
const quote={address:address(9),symbol:'USDC',name:'USD Coin',decimals:6};
const account=address(50);
const makeMarket=(venue,n)=>({venue,factory:address(n+10),vault:address(n+20),creator:account,token:{address:address(n),symbol:venue==='bankr'?'FUS_BANKR':'FUS_CLANKER',name:venue==='bankr'?'Fusion Bankr Portfolio':'Fusion Clanker Portfolio',decimals:18},
 launchBlock:95,launchTimestamp:block.timestamp-3600,assets:[],collateral:[],routes:{},pool:{currency0:address(n),currency1:quote.address,fee:3000,tickSpacing:60,hooks:address(70)},
 maxSupply:1000000n*10n**18n,outstanding:1000n*10n**18n,inventory:999000n*10n**18n,creatorCredit:0n,accumulationCash:0n,retirementCash:0n,pending:{creator:0n,accumulation:0n,retirement:0n},
 unclaimedRevenue:0n,revenue:{denominator:10000,accumulation:5000,retirement:5000,minStrategyQuote:0n},lastAccumulation:0,lastRetirement:0,buyFeeBps:0,closed:false,userShares:0n,warnings:[]});
const markets=[makeMarket('clanker',1),makeMarket('bankr',2)];
markets[0].issuanceModel='deposit';
markets[0].valuation={basis:'recursive-backing',block,assetValuesQuote:[],strategyCashQuote:0n,
 navQuote:1234567n,backingQuote:1234567000n,warnings:[]};
if(new URLSearchParams(location.search).has('nav-sort')){
 markets.forEach((market,index)=>{market.issuanceModel='deposit';market.valuation={basis:'recursive-backing',block,
 assetValuesQuote:[],strategyCashQuote:0n,navQuote:9007199254740992n+BigInt(index),
 backingQuote:9007199254740993n-BigInt(index),warnings:[]}});
}
const unavailable=()=>{throw new Error('Mock catalog browser harness never sends transactions')};
function App(){
 const [selected,setSelected]=useState('clanker');
 useEffect(()=>{const change=()=>setSelected('bankr');window.addEventListener('fixture-venue-change',change);return()=>window.removeEventListener('fixture-venue-change',change)},[]);
 const [scope,setScope]=useState('dual-browser-fixture');
 useEffect(()=>{const change=()=>setScope('second-wallet-scope');window.addEventListener('fixture-wallet-change',change);return()=>window.removeEventListener('fixture-wallet-change',change)},[]);
 const backends=useMemo(()=>Object.fromEntries(markets.map(m=>[m.venue,{manifest:{venue:m.venue,chainId:8453,settlementToken:quote.address,maxSupply:m.maxSupply.toString(),contracts:{factory:m.factory},assets:[{address:address(104),label:'OPERATOR_ASSET',assetClass:'stock',issuer:'Browser fixture issuer',exactTransferReviewed:true}]},provider:{}}])),[]);
 const snapshots=useMemo(()=>Object.fromEntries(markets.map(m=>[m.venue,{venue:m.venue,chainId:8453,factory:m.factory,block,quote,markets:[m],account,warnings:[]}])),[]);
 const host=useMemo(()=>({mode:'live',load:async()=>({mode:'live',scope,now:block.timestamp,live:{...snapshots[selected],markets,deployments:snapshots},
   factory:{address:snapshots[selected].factory,usd:quote.address,maxSupply:1000000n*10n**18n,minimumLiquidity:0n,identityReady:false,candidates:[]},assets:{},indexes:[],user:null,dividendsLive:false,routerReady:false}),
   create:unavailable,mineSalt:unavailable,predictToken:unavailable,mint:unavailable,redeem:unavailable,poolTrade:unavailable,claim:unavailable,observe:unavailable,accumulate:unavailable,retire:unavailable,forward:unavailable,dispatch:unavailable}),[selected,scope]);
 const runtime={backend:host,liveBackend:backends[selected],launchpads:{selected,select:setSelected,options:[{venue:'clanker',label:'Clanker',available:true},{venue:'bankr',label:'Bankr',available:true}]},
   resolveMarket:(market)=>({backend:backends[market.venue],snapshot:snapshots[market.venue]}),
   wallet:{address:account,isConnected:true,isWrongNetwork:false,connect:unavailable,switchChain:unavailable},
   i18n:{locale:'en',t:(key,fallback,params)=>Object.entries(params||{}).reduce((text,[name,value])=>text.replaceAll('{'+name+'}',String(value)),messages.en[key]||fallback||key)},
   notify:{success:()=>{},error:()=>{},warning:()=>{},info:()=>{}}};
 return <FusionView runtime={runtime} walletScope={scope}/>;
}
createRoot(document.getElementById('root')).render(<App/>);
`;
const bundle = await build({
  stdin: { contents: entry, resolveDir: root, loader: "tsx" },
  bundle: true,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  write: false,
  tsconfig: path.join(root, "tsconfig.json"),
  define: { "process.env.NODE_ENV": '"development"', "process.env.NEXT_PUBLIC_UNIFIED_ASSET_DATA": '"false"' },
  plugins: [
    {
      name: "mock-read-only-market-statistics",
      setup(build) {
        build.onLoad({ filter: /\/live\/useMarketStats\.ts$/ }, () => ({
          contents:
            "const empty={};export function useMarketStats(){return empty}",
          loader: "ts",
        }));
      },
    },
  ],
});
const css = await postcss([
  tailwindcss({
    content: [path.join(root, "src/**/*.{ts,tsx}")],
    theme: { extend: {} },
    plugins: [],
  }),
]).process(await readFile(path.join(root, "app/globals.css"), "utf8"), {
  from: path.join(root, "app/globals.css"),
});
const server = http.createServer((request, response) => {
  const file =
    request.url === "/fixture.js"
      ? ["text/javascript", bundle.outputFiles[0].text]
      : request.url === "/fixture.css"
        ? ["text/css", css.css]
        : [
            "text/html",
            '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>',
          ];
  response.setHeader("content-type", file[0]);
  response.end(file[1]);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const listening = server.address();
assert(listening && typeof listening !== "string");
let browser;
try {
  const runtime = process.env.CHROMIUM_RUNTIME_MODULE
    ? await import(
        pathToFileURL(path.resolve(process.env.CHROMIUM_RUNTIME_MODULE)).href
      )
    : undefined;
  const embedded = runtime?.default ?? runtime;
  browser = await chromium.launch({
    headless: true,
    args: embedded?.args ?? ["--no-sandbox", "--disable-dev-shm-usage"],
    ...(embedded
      ? { executablePath: await embedded.executablePath() }
      : process.env.CHROMIUM_EXECUTABLE
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE }
        : {}),
  });
  const page = await browserPage(
    browser.newPage({
      viewport: { width: 1440, height: 1100 },
      reducedMotion: "reduce",
    }),
  );
  page.setDefaultTimeout(12_000);
  const artifacts = "test-results/batch-2/final-ui";
  await mkdir(artifacts, { recursive: true });
  const capture = async (state: string) => {
    for (const viewport of [{ width: 1440, height: 1100 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${state} fits ${viewport.width}px viewport`);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `${artifacts}/${viewport.width}-${state}.png`, fullPage: true });
      if (viewport.width === 390) {
        await page.locator("table").scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${artifacts}/390-${state}-viewport.png` });
      }
    }
    await page.setViewportSize({ width: 1440, height: 1100 });
  };
  const errors: unknown = [],
    requests: Array<{ sources: string | null; q: string | null; cursor: string | null }> = [];
  page.on("pageerror", (error) => arrayValue(errors).push(error.message));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !message.text().includes("Failed to load resource")
    )
      arrayValue(errors).push(message.text());
  });
  let time = Date.now();
  let cachedOutage = false;
  let refreshFailed = false;
  let releaseSlow: (() => void) | undefined;
  const slowRead = new Promise<void>(resolve => { releaseSlow = resolve; });
  let releaseScopeRead: (() => void) | undefined;
  const scopeRead = new Promise<void>(resolve => { releaseScopeRead = resolve; });
  const unavailable = (source: CatalogSource) => err({ source, code: "SOURCE_UNAVAILABLE" as const, retryAtMs: none<number>() });
  const sourceId = { clanker: 101, bankr: 102, stocks: 103 };
  const row = (source: CatalogSource, search: string, id = sourceId[source]): Candidate => {
    const missing = { status: "unavailable", reason: "not-reported" } as const;
    const asset: CatalogRow = {
      identity: { chainId: 8453, address: `0x${id.toString(16).padStart(40, "0")}` }, execution: { kind: "source-chain" },
      symbol: search ? `${search.toUpperCase()}_${id}` : { clanker: "CLANKER_ASSET", bankr: "BANKR_ASSET", stocks: "STOCK_ASSET" }[source],
      name: `${source} ${search} fixture candidate`, logoUrl: none(), provenance: [source],
      creator: none(), launchedAtMs: none(), reportedChanges: [],
      price: missing, supply: missing, supplyValueUsd: missing,
      volume: search.startsWith("metrics") ? { status: "available", value: { amount: 0, unit: "USD", interval: { startMs: time - 3_600_000, endMs: time, coverage: "partial" } },
        context: { source, fetchedAtMs: time, measuredAtMs: none(), block: none() } } : missing,
      change: search.startsWith("metrics") ? { status: "available", value: { amount: search === "metrics-complete" ? 0 : 12, unit: "percentage-points",
        interval: { startMs: time - (search === "metrics-complete" ? 86_400_000 : 3_600_000), endMs: time, coverage: search === "metrics-complete" ? "complete" : "partial" } },
        context: { source, fetchedAtMs: time, measuredAtMs: none(), block: none() } } : missing,
    };
    if (search.startsWith("reported-")) {
      const context = { source, fetchedAtMs: time, measuredAtMs: none<number>(), block: none<{ number: string; hash: string }>() };
      asset.creator = some(address(88));
      asset.launchedAtMs = some(time - 1_800_000);
      asset.reportedChanges = ([1, 4, 12, 24] as const).map(windowHours => ({ ...(search === "reported-stale"
          ? { status: "stale" as const, staleSinceMs: time - 1000 } : { status: "available" as const }),
        value: { windowHours, amount: windowHours === 1 ? 0 : windowHours,
          unit: "percentage-points" as const, coverage: search === "reported-unknown" ? "unknown" as const : "partial" as const }, context }));
    }
    if (search === "metric-matrix") {
      const context = { source, fetchedAtMs: time, measuredAtMs: none<number>(), block: none<{ number: string; hash: string }>() };
      const index = id - 300;
      asset.symbol = `MATRIX_${index}`;
      const supplyAmounts = [500, 0, 200, 100, 300, 600, 700, 800, 900];
      asset.supplyValueUsd = index === 4 ? missing : index === 5 ? { status: "inapplicable", reason: "not-a-product-metric" } : index === 2
        ? { status: "stale", value: { amount: supplyAmounts[index] ?? 0, unit: "USD" }, context, staleSinceMs: time - 1_000 }
        : { status: "available", value: { amount: supplyAmounts[index] ?? 0, unit: "USD" }, context };
      const change = { amount: [10, 0, 99, 88, 77, -5, 66, 55, 44][index] ?? 0, unit: "percentage-points" as const,
        interval: { startMs: time - (index === 4 ? 3_600_000 : index === 8 ? 172_800_000 : 86_400_000), endMs: time,
          coverage: index === 2 ? "partial" as const : index === 6 ? "unknown" as const : "complete" as const } };
      asset.change = index === 3 ? { status: "stale", value: change, context, staleSinceMs: time - 1_000 } : { status: "available", value: change, context };
      // A supply-only observation also exercises the provenance fallback line.
      if (index === 7) asset.change = missing;
    }
    return { row: asset, launchedAtMs: none() };
  };
  const read: ProviderRead = async (source, query, cursor) => {
    if (query.search === "slow") await slowRead;
    if (query.search === "scope-slow") await scopeRead;
    if (query.search === "uncached-outage" || (query.search === "cached" && cachedOutage) ||
      (query.search === "partial-empty" && source === "bankr")) return unavailable(source);
    if (query.search === "complete-empty" || query.search === "partial-empty") return ok({ rows: [], next: none(), fetchedAtMs: time });
    const rows = query.search === "metric-matrix" ? Array.from({ length: 9 }, (_, n) => row(source, query.search, 300 + n)) : query.search === "paged" ? Array.from({ length: cursor.kind === "none" ? 20 : 1 }, (_, n) =>
      row(source, query.search, 200 + (cursor.kind === "none" ? n : 20))) : [row(source, query.search)];
    return ok({ rows, next: query.search === "paged" && cursor.kind === "none" ? some("provider-page-2") : none(), fetchedAtMs: time });
  };
  const handler = createCatalogHandler(createCatalogService(read, () => time));
  await page.route("**/api/assets?*", route => {
    throw new Error(`Picker unexpectedly called legacy catalog: ${route.request().url()}`);
  });
  await page.route("**/api/v1/assets?*", async route => {
    const url = new URL(route.request().url());
    requests.push({ sources: url.searchParams.get("sources"), q: url.searchParams.get("q"), cursor: url.searchParams.get("cursor") });
    if (url.searchParams.get("q") === "cached" && refreshFailed) {
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "CATALOG_UNAVAILABLE", failedSources: [
        { source: "clanker", code: "SOURCE_INVALID_DATA", retryAtMs: none() },
        { source: "bankr", code: "SOURCE_RATE_LIMITED", retryAtMs: some(time + 60_000) },
        { source: "stocks", code: "SOURCE_UNAVAILABLE", retryAtMs: none() },
      ] }) });
      return;
    }
    const result = await handler(new Request(url));
    await route.fulfill({ status: result.status, contentType: "application/json", body: await result.text() });
  });
  await page.goto(`http://127.0.0.1:${listening.port}`);
  await page.getByRole("heading", { name: /Community markets/ }).waitFor();
  await page.locator("[data-live-block='100']").waitFor();
  await page.getByText("FUS_CLANKER", { exact: true }).first().waitFor();
  await page.getByText("FUS_BANKR", { exact: true }).first().waitFor();
  assert.equal(await page.getByText("BANKR_ASSET", { exact: true }).count(), 0);
  assert.equal(
    requests.length,
    0,
    "Fusion-only discovery must not wait for any public catalog",
  );
  for (const viewport of [{ width: 1440, height: 1100 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const depositRow = page.locator("li").filter({ has: page.getByText("FUS_CLANKER", { exact: true }) });
    await expect(depositRow).toHaveCount(1);
    const nav = depositRow.locator('[title="NAV per share is vault backing divided by outstanding shares at this block."]').filter({ visible: true });
    await expect(nav).toContainText("NAV/share");
    await expect(nav).toContainText("1.234567 USDC");
    await expect(depositRow).toContainText("1234.567 USDC");
    if (viewport.width === 1440) await expect(page.getByRole("button", { name: "Price / NAV", exact: true })).toBeVisible();
    await page.screenshot({ path: `${artifacts}/${viewport.width}-deposit-nav.png`, fullPage: true });
    await page.getByRole("button", { name: "Grid", exact: true }).click();
    await expect(nav).toContainText("NAV/share");
    await expect(nav).toContainText("1.234567 USDC");
    await page.screenshot({ path: `${artifacts}/${viewport.width}-deposit-nav-grid.png`, fullPage: true });
    await page.getByRole("button", { name: "List", exact: true }).click();
  }
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page
    .getByRole("button", { name: "Launch a market", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "02 Vault", exact: true }).click();
  const tabs = page.getByRole("group", { name: "Vault assets", exact: true });
  for (const label of [
    "All",
    "Clanker",
    "Stocks",
    "Trending",
    "Fusion",
  ])
    await tabs.getByRole("button", { name: label, exact: true }).waitFor();
  await tabs.getByRole("button", { name: /^Selected/ }).waitFor();
  const table = page.locator("table");
  await expect.poll(() => requests.length).toBe(1);
  assert.equal(requests[0]?.sources?.split(",").length, 3, "blended picker uses one request for all requested sources");
  await expect(tabs.getByRole("button", { name: "Bankr", exact: true })).toHaveCount(0);
  await table.getByText("BANKR_ASSET", { exact: true }).waitFor();
  await table.getByText("BANKR_ASSET", { exact: true }).click();
  await tabs.getByRole("button", { name: "Stocks", exact: true }).click();
  await table.getByText("STOCK_ASSET", { exact: true }).click();
  await tabs.getByRole("button", { name: /^Selected/ }).click();
  await table.getByText("BANKR_ASSET", { exact: true }).waitFor();
  await table.getByText("STOCK_ASSET", { exact: true }).waitFor();
  const previousRequests = requests.length;
  await page
    .getByRole("textbox", { name: "Search assets", exact: true })
    .fill("BANKR");
  await table.getByText("BANKR_ASSET", { exact: true }).waitFor();
  assert.equal(
    await table.getByText("STOCK_ASSET", { exact: true }).count(),
    0,
  );
  await page
    .getByRole("textbox", { name: "Search assets", exact: true })
    .fill("");
  assert.equal(
    requests.length,
    previousRequests,
    "Selected search must be local",
  );
  // A legacy host can still change deployments. The launch wizard exposes no Bankr selector.
  await expect(page.getByRole("group", { name: "Launch venue", exact: true })).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-venue-change")));
  await expect(page.getByText(/Native Fusion launches support Clanker only/)).toBeVisible();
  await table.getByText("BANKR_ASSET", { exact: true }).waitFor();
  await table.getByText("STOCK_ASSET", { exact: true }).waitFor();
  assert.equal(
    await table.locator("tbody tr[aria-selected='true']").count(),
    2,
    "Switching launch venue retains both basket selections",
  );
  const retainedBankr = table.locator("tbody tr").filter({ hasText: "BANKR_ASSET" });
  await expect(retainedBankr.locator("td").nth(2)).toContainText("Bankr");
  await expect(retainedBankr.locator("td").nth(2)).not.toContainText("Origin unverified");
  await expect(retainedBankr.locator("td").nth(8)).toHaveText("—");
  await capture("selected");
  await tabs.getByRole("button", { name: "Fusion", exact: true }).click();
  await table.getByText("FUS_CLANKER", { exact: true }).waitFor();
  await table.getByText("FUS_BANKR", { exact: true }).waitFor();
  assert.equal(await table.locator("tbody tr").count(), 2);
  await tabs.getByRole("button", { name: "Trending", exact: true }).click();
  await table.getByText("CLANKER_ASSET", { exact: true }).waitFor();
  await table.getByText("BANKR_ASSET", { exact: true }).waitFor();
  await table.getByText("STOCK_ASSET", { exact: true }).waitFor();
  await expect(table.getByText("OPERATOR_ASSET", { exact: true })).toHaveCount(0);
  await table.getByText("FUS_CLANKER", { exact: true }).waitFor();
  await table.getByText("FUS_BANKR", { exact: true }).waitFor();
  assert.equal(
    await table.locator("tbody tr").count(),
    5,
    "Trending includes curated stocks and registry-only Fusion rows from both venues",
  );
  await page.getByText(/Provider ranks are not comparable/).waitFor();
  await capture("trending");
  await tabs.getByRole("button", { name: "Clanker", exact: true }).click();
  await table.getByText("CLANKER_ASSET", { exact: true }).waitFor();
  assert.equal(
    await table.getByText("BANKR_ASSET", { exact: true }).count(),
    0,
  );
  await tabs.getByRole("button", { name: "All", exact: true }).click();
  await table.getByText("STOCK_ASSET", { exact: true }).waitFor();
  const picker = page.locator("#launch-assets");
  const search = page.getByRole("textbox", { name: "Search assets", exact: true });
  await tabs.getByRole("button", { name: "Clanker", exact: true }).click();
  await search.fill("paged");
  await expect(table.locator("tbody tr")).toHaveCount(20);
  assert.equal(requests.filter(request => request.q === "paged").length, 1, "first page makes one HTTP request");
  await picker.getByRole("button", { name: "Load more assets", exact: true }).click();
  await expect(table.locator("tbody tr")).toHaveCount(21);
  const pageRequests = requests.filter(request => request.q === "paged");
  assert.equal(pageRequests.length, 2, "loading next page makes one additional HTTP request");
  assert.equal(pageRequests[0]?.cursor, null);
  assert.ok(pageRequests[1]?.cursor);

  await search.fill("metrics");
  const shortHistory = table.locator("tbody tr").filter({ hasText: "METRICS_101" });
  await expect(shortHistory.locator("td").nth(8)).toHaveText("—");
  await expect(shortHistory.locator("td").nth(9)).toHaveText("0 USD");
  await expect(shortHistory.locator("td").nth(9)).toHaveAttribute("title", /partial coverage/);
  await search.fill("metrics-complete");
  const fullHistory = table.locator("tbody tr").filter({ hasText: "METRICS-COMPLETE_101" });
  await expect(fullHistory.locator("td").nth(8)).toHaveText("0.0%");

  for (const viewport of [{ width: 1440, height: 1100 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await search.fill("reported-matrix");
    const reported = table.locator("tbody tr").filter({ hasText: "REPORTED-MATRIX_101" });
    await expect(reported.locator("td").nth(2)).toContainText("Clanker observation");
    await expect(reported.locator("td").nth(3)).toHaveAttribute("title", address(88));
    await expect(reported.locator("td").nth(4)).not.toHaveText("—");
    for (const [column, amount, hours] of [[5, "0.0%", 1], [6, "+4.0%", 4], [7, "+12.0%", 12], [8, "+24.0%", 24]] as const) {
      const cell = reported.locator("td").nth(column);
      await expect(cell).toContainText(amount);
      await expect(cell).toContainText("since launch");
      await expect(cell).toHaveAttribute("title", new RegExp(`Provider-labelled ${hours}h price change.*Partial history`));
      await expect(table.locator("th").nth(column)).toContainText("Reported");
      await expect(cell.locator("span").first()).toHaveClass(/decoration-dotted/);
    }
    await page.screenshot({ path: `${artifacts}/${viewport.width}-reported-partial.png`, fullPage: true });
    await search.fill("reported-unknown");
    const unknownHistory = table.locator("tbody tr").filter({ hasText: "REPORTED-UNKNOWN_101" }).locator("td").nth(8);
    await expect(unknownHistory).toHaveText("+24.0%");
    await expect(unknownHistory).toHaveAttribute("title", /Coverage of the labelled period is unverified/);
    await search.fill("reported-stale");
    const staleReported = table.locator("tbody tr").filter({ hasText: "REPORTED-STALE_101" }).locator("td").nth(8);
    await expect(staleReported).toContainText("+24.0%");
    await expect(staleReported).toContainText("since launch · stale");
    await expect(staleReported).toHaveAttribute("title", /stale since/i);
    await search.fill("metric-matrix");
    await expect(table.locator("tbody tr")).toHaveCount(9);
    const matrixRow = (index: number) => table.locator("tbody tr").filter({ hasText: `MATRIX_${index}` });
    for (const [index, value] of [[0, "500 USD"], [1, "0 USD"], [2, "200 USD"], [3, "100 USD"], [4, "—"], [5, "—"], [7, "800 USD"]] as const)
      await expect(matrixRow(index).locator("td").nth(10)).toHaveText(value);
    await expect(matrixRow(2).locator("td").nth(10)).toHaveAttribute("title", /stale since/i);
    await expect(matrixRow(7).locator("td").nth(2)).toContainText("Clanker observation");
    for (const [index, value] of [[0, "+10.0%"], [1, "0.0%"], [2, "—"], [3, "—"], [4, "—"], [5, "-5.0%"], [6, "—"], [8, "—"]] as const)
      await expect(matrixRow(index).locator("td").nth(8)).toHaveText(value);
    await expect(matrixRow(2).locator("td").nth(8)).toHaveAttribute("title", /partial coverage/);
    await expect(matrixRow(3).locator("td").nth(8)).toHaveAttribute("title", /stale/);
    await expect(matrixRow(4).locator("td").nth(8)).toHaveAttribute("title", /not a complete 24h return.*over 1h/);
    const order = async () => table.locator("tbody tr td:nth-child(2) .font-bold").allTextContents();
    const supplySort = table.getByRole("button", { name: "Provider supply value (USD)", exact: true });
    await supplySort.click();
    assert.deepEqual(await order(), [8, 7, 6, 0, 2, 3, 1, 4, 5].map(n => `MATRIX_${n}`));
    await supplySort.click();
    assert.deepEqual(await order(), [1, 3, 2, 0, 6, 7, 8, 4, 5].map(n => `MATRIX_${n}`));
    const changeSort = table.getByRole("button", { name: "24h", exact: true });
    await changeSort.click();
    assert.deepEqual(await order(), [0, 1, 5, 2, 3, 4, 6, 7, 8].map(n => `MATRIX_${n}`));
    await changeSort.click();
    assert.deepEqual(await order(), [5, 1, 0, 2, 3, 4, 6, 7, 8].map(n => `MATRIX_${n}`));
    await changeSort.click();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: `${artifacts}/${viewport.width}-metrics.png`, fullPage: true });
    await table.evaluate(element => { const container = element.parentElement; if (container) container.scrollLeft = container.scrollWidth; });
    await page.screenshot({ path: `${artifacts}/${viewport.width}-supply-values.png`, fullPage: true });
    await table.evaluate(element => { const container = element.parentElement; if (container) container.scrollLeft = 0; });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await page.setViewportSize({ width: 1440, height: 1100 });

  await search.fill("slow");
  await expect.poll(() => requests.some(request => request.q === "slow")).toBe(true);
  await capture("loading");
  await search.fill("fresh");
  await table.getByText("FRESH_101", { exact: true }).waitFor();
  releaseSlow?.();
  await page.waitForTimeout(100);
  await expect(table.getByText("FRESH_101", { exact: true })).toBeVisible();
  assert.equal(await table.getByText("SLOW_101", { exact: true }).count(), 0, "late old query cannot replace current rows");

  await search.fill("");
  await tabs.getByRole("button", { name: "All", exact: true }).click();
  const catalogState = picker;
  await search.fill("complete-empty");
  await expect(catalogState.getByText("No assets match in the requested sources.", { exact: true })).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(0);
  await capture("empty");
  await search.fill("partial-empty");
  await expect(catalogState.getByText("Some sources are unavailable. Showing results from the others.", { exact: false })).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(0);
  await expect(catalogState.getByRole("button", { name: /Retry/ })).toBeVisible();
  await capture("partial-empty");
  await search.fill("cached");
  await expect(catalogState.getByRole("button", { name: "Refresh sources", exact: true })).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(3);
  cachedOutage = true; time += 11_000;
  await catalogState.getByRole("button", { name: "Refresh sources", exact: true }).click();
  await expect(catalogState.getByText(/Sources are unavailable. Showing saved results/)).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await capture("cached");
  const observedBeforeFailure = await catalogState.getByRole("alert").filter({ hasText: /Clanker · 1 loaded/ }).innerText();
  refreshFailed = true;
  await catalogState.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(catalogState.getByText(/Couldn't update assets/)).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(3);
  const clankerLine = catalogState.getByRole("alert").filter({ hasText: /Clanker · 1 loaded/ });
  await expect(clankerLine).toContainText("returned invalid data");
  assert.equal((await clankerLine.innerText()).split("observed ")[1], observedBeforeFailure.split("observed ")[1], "failed refresh retains original observation timestamp");
  await expect(catalogState.getByRole("alert").filter({ hasText: /Bankr · 1 loaded/ })).toContainText("rate limited until");
  await page.screenshot({ path: `${artifacts}/desktop-refresh-failed.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(clankerLine).toContainText("returned invalid data");
  await page.screenshot({ path: `${artifacts}/mobile-refresh-failed.png`, fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1100 });
  await search.fill("uncached-outage");
  await expect(catalogState.getByText(/Couldn.t load assets. Asset sources are unavailable/)).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(0);
  await expect(catalogState.getByRole("button", { name: /Retry/ })).toBeVisible();

  await mkdir("test-results/batch-2/catalog-browser", { recursive: true });
  await page.screenshot({ path: "test-results/batch-2/catalog-browser/desktop-outage.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
    "Mobile page must fit the viewport; table scrolls inside its own container",
  );
  await page.screenshot({ path: "test-results/batch-2/catalog-browser/mobile-outage.png", fullPage: true });
  await search.fill("complete-empty");
  await expect(catalogState.getByText("No assets match in the requested sources.", { exact: true })).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(0);
  await search.fill("scope-slow");
  await expect.poll(() => requests.some(request => request.q === "scope-slow")).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-wallet-change")));
  // The URL stays on Launch. A new wallet starts at Identity without the previous wallet's picker.
  await expect(page.locator("#fusion-create-name")).toBeVisible();
  await expect(picker).toHaveCount(0);
  releaseScopeRead?.();
  await page.waitForTimeout(100);
  assert.equal(await page.getByText("SCOPE-SLOW_101", { exact: true }).count(), 0, "old wallet scope response cannot reopen or populate the picker");
  await page.goto(`http://127.0.0.1:${listening.port}/?nav-sort=1`);
  await page.getByRole("heading", { name: /Community markets/ }).waitFor();
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.locator("[data-live-block='100']").waitFor();
  const navOrder = () => page.locator('li button[aria-label^="Open FUS_"]').evaluateAll(elements => elements.map(element => element.getAttribute("aria-label")));
  const navSort = page.getByRole("button", { name: "NAV/share", exact: true });
  await navSort.click();
  assert.deepEqual(await navOrder(), ["Open FUS_BANKR", "Open FUS_CLANKER"], "adjacent bigint NAV values sort descending exactly above Number.MAX_SAFE_INTEGER");
  await page.getByRole("button", { name: /^NAV\/share/ }).click();
  assert.deepEqual(await navOrder(), ["Open FUS_CLANKER", "Open FUS_BANKR"]);
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  assert.deepEqual(await navOrder(), ["Open FUS_CLANKER", "Open FUS_BANKR"], "backing sort retains adjacent raw quote differences");
  await page.getByRole("button", { name: /^Vault ·/ }).click();
  assert.deepEqual(await navOrder(), ["Open FUS_BANKR", "Open FUS_CLANKER"]);
  assert.deepEqual(errors, []);
  console.log(
    `PASS: browser ${browser.version()} — actual FusionView, six picker tabs, Fusion-only discovery, Bankr/Stocks selection, local selected search, venue-switch retention, Trending includes curated stock candidates and both Fusion registries, exact deposit NAV labels, provider-reported partial/unknown/stale windows and metadata, supply value and fixed-24h display/sorting, failed-refresh warning precedence and retained timestamps, desktop/mobile state matrix, four real-handler HTTP outcomes, one request per page, stale query rejection, blended coverage and mobile fit (deterministic read-only fixtures; no transactions)`,
  );
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}

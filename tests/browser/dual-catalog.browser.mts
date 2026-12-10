import { browserPage } from "../helpers/browser-runtime.cts";
import { arrayValue } from "../helpers/assert-values.cts";
// Actual FusionView; mocked read-only runtime and public catalog pages. No wallet, RPC or transaction is used.
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { frontend, frontendRequire } from "../helpers/paths.cts";
const postcss = frontendRequire("postcss"),
  tailwindcss = frontendRequire("tailwindcss");
import { chromium } from "@playwright/test";

const root = frontend;
const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const entry = `
import React,{useMemo,useState} from 'react';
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
const unavailable=()=>{throw new Error('Mock catalog browser harness never sends transactions')};
function App(){
 const [selected,setSelected]=useState('clanker');
 const backends=useMemo(()=>Object.fromEntries(markets.map(m=>[m.venue,{manifest:{venue:m.venue,chainId:8453,settlementToken:quote.address,maxSupply:m.maxSupply.toString(),contracts:{factory:m.factory},assets:[{address:address(104),label:'OPERATOR_ASSET',assetClass:'stock',issuer:'Browser fixture issuer',exactTransferReviewed:true}]},provider:{}}])),[]);
 const snapshots=useMemo(()=>Object.fromEntries(markets.map(m=>[m.venue,{venue:m.venue,chainId:8453,factory:m.factory,block,quote,markets:[m],account,warnings:[]}])),[]);
 const host=useMemo(()=>({mode:'live',load:async()=>({mode:'live',scope:'dual-browser-fixture',now:block.timestamp,live:{...snapshots[selected],markets,deployments:snapshots},
   factory:{address:snapshots[selected].factory,usd:quote.address,maxSupply:1000000n*10n**18n,minimumLiquidity:0n,identityReady:false,candidates:[]},assets:{},indexes:[],user:null,dividendsLive:false,routerReady:false}),
   create:unavailable,mineSalt:unavailable,predictToken:unavailable,mint:unavailable,redeem:unavailable,poolTrade:unavailable,claim:unavailable,observe:unavailable,accumulate:unavailable,retire:unavailable,forward:unavailable,dispatch:unavailable}),[selected]);
 const runtime={backend:host,liveBackend:backends[selected],launchpads:{selected,select:setSelected,options:[{venue:'clanker',label:'Clanker',available:true},{venue:'bankr',label:'Bankr',available:true}]},
   resolveMarket:(market)=>({backend:backends[market.venue],snapshot:snapshots[market.venue]}),
   wallet:{address:account,isConnected:true,isWrongNetwork:false,connect:unavailable,switchChain:unavailable},
   i18n:{locale:'en',t:(key,fallback,params)=>Object.entries(params||{}).reduce((text,[name,value])=>text.replaceAll('{'+name+'}',String(value)),messages.en[key]||fallback||key)},
   notify:{success:()=>{},error:()=>{},warning:()=>{},info:()=>{}}};
 return <FusionView runtime={runtime} walletScope="dual-browser-fixture"/>;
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
  define: { "process.env.NODE_ENV": '"development"' },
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
  const errors: unknown = [],
    requests = [];
  page.on("pageerror", (error) => arrayValue(errors).push(error.message));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !message.text().includes("Failed to load resource")
    )
      arrayValue(errors).push(message.text());
  });
  await page.route("**/api/assets?*", (route) => {
    const url = new URL(route.request().url()),
      source = url.searchParams.get("source"),
      q = (url.searchParams.get("q") ?? "").toLowerCase();
    requests.push({ source, q });
    assert.ok(
      source === "clanker" || source === "bankr" || source === "stocks",
      "UI must name a fixed catalog source",
    );
    const n = { clanker: 101, bankr: 102, stocks: 103 }[source];
    const asset = {
      address: address(n),
      chainId: 8453,
      symbol: {
        clanker: "CLANKER_ASSET",
        bankr: "BANKR_ASSET",
        stocks: "STOCK_ASSET",
      }[source],
      name: `${source} fixture candidate`,
      nameKey: "",
      group: source === "stocks" ? "stock" : "graduate",
      category: source === "stocks" ? "stock" : "unknown",
      pool: null,
      change: 0,
      sources: [source],
      launchVenue: source === "stocks" ? undefined : source,
      capability: { inKind: "unknown", quote: "unknown" },
      trending: { creator: address(50), createdAt: new Date().toISOString() },
      catalogMetrics:
        source === "stocks"
          ? undefined
          : {
              source,
              observedAt: Date.now(),
              priceUsd: 1,
              supplyValueUsd: 10_000_000,
              volume24hUsd: 1000,
              changes: [1, 2, 3, 4],
            },
    };
    return route.fulfill({
      json: {
        source,
        chainId: 8453,
        assets:
          !q || `${asset.symbol} ${asset.name}`.toLowerCase().includes(q)
            ? [asset]
            : [],
        nextCursor: null,
        incomplete: false,
        observedAt: Date.now(),
        coverage:
          "Deterministic browser fixture; no live API or trading claims.",
      },
    });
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
  await page
    .getByRole("button", { name: "Launch a market", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "02 Vault", exact: true }).click();
  const tabs = page.getByRole("group", { name: "Vault assets", exact: true });
  for (const label of [
    "All",
    "Clanker",
    "Bankr",
    "Stocks",
    "Trending",
    "Fusion",
  ])
    await tabs.getByRole("button", { name: label, exact: true }).waitFor();
  await tabs.getByRole("button", { name: /^Selected/ }).waitFor();
  const table = page.locator("table");
  await tabs.getByRole("button", { name: "Bankr", exact: true }).click();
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
  const launchpads = page.getByRole("group", {
    name: "Launch venue",
    exact: true,
  });
  await launchpads.getByRole("button", { name: "Bankr", exact: true }).click();
  assert.equal(
    await launchpads
      .getByRole("button", { name: "Bankr", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  await table.getByText("BANKR_ASSET", { exact: true }).waitFor();
  await table.getByText("STOCK_ASSET", { exact: true }).waitFor();
  assert.equal(
    await table.locator("tbody tr[aria-selected='true']").count(),
    2,
    "Switching launch venue retains both basket selections",
  );
  await tabs.getByRole("button", { name: "Fusion", exact: true }).click();
  await table.getByText("FUS_CLANKER", { exact: true }).waitFor();
  await table.getByText("FUS_BANKR", { exact: true }).waitFor();
  assert.equal(await table.locator("tbody tr").count(), 2);
  await tabs.getByRole("button", { name: "Trending", exact: true }).click();
  await table.getByText("CLANKER_ASSET", { exact: true }).waitFor();
  await table.getByText("BANKR_ASSET", { exact: true }).waitFor();
  await table.getByText("STOCK_ASSET", { exact: true }).waitFor();
  await table.getByText("OPERATOR_ASSET", { exact: true }).waitFor();
  await table.getByText("FUS_CLANKER", { exact: true }).waitFor();
  await table.getByText("FUS_BANKR", { exact: true }).waitFor();
  assert.equal(
    await table.locator("tbody tr").count(),
    6,
    "Trending includes stock, operator and registry-only Fusion rows from both venues",
  );
  await page.getByText(/Provider ranks are not comparable/).waitFor();
  await tabs.getByRole("button", { name: "Clanker", exact: true }).click();
  await table.getByText("CLANKER_ASSET", { exact: true }).waitFor();
  assert.equal(
    await table.getByText("BANKR_ASSET", { exact: true }).count(),
    0,
  );
  await tabs.getByRole("button", { name: "All", exact: true }).click();
  await table.getByText("STOCK_ASSET", { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
    "Mobile page must fit the viewport; table scrolls inside its own container",
  );
  assert.deepEqual(errors, []);
  console.log(
    `PASS: browser ${browser.version()} — actual FusionView, seven picker tabs, Fusion-only discovery, Bankr/Stocks selection, local selected search, venue-switch retention, Trending includes Stocks/operator candidates and both Fusion registries, blended coverage and mobile fit (mock read-only fixtures; no transactions)`,
  );
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}

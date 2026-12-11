import assert from "node:assert/strict";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "@playwright/test";

// A null-rendering React probe exercises hook ownership without adding product UI.
const frontend = path.resolve("frontend");
const bundle = await build({
  stdin: {
    resolveDir: frontend,
    loader: "ts",
    contents: `
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useShellSnapshot } from './src/fusion/shell/useShellSnapshot';
import { publishLaunchEvidence } from './src/fusion/live/launchReceipt';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const pending = [];
const first = { loadShell: (account, signal) => new Promise(resolve => pending.push({ account, signal, resolve })) };
const second = { loadShell: first.loadShell };
const renders = [];
let current;
function Probe({ backend, account, enabled }) {
 current = useShellSnapshot(backend, account, enabled);
 renders.push({ account, snap: current.snap?.scope ?? null, failed: current.loadError });
 return null;
}
const root = createRoot(document.getElementById('root'));
const check = (condition, message) => { if (!condition) throw new Error(message); };
const render = async (backend, account, enabled = true) => {
 const start = renders.length;
 await act(async () => root.render(createElement(Probe, { backend, account, enabled })));
 return renders.slice(start);
};
const finish = async (request, scope) => act(async () => request.resolve({ kind: 'ok', value: { scope } }));
(async () => {
 await render(first, 'account-a');
 check(current.snap === null, 'initial read must be unavailable');
 await finish(pending.shift(), 'a');
 check(current.snap?.scope === 'a', 'first account read must publish');
 const accountChange = await render(first, 'account-b');
 check(accountChange.every(value => value.snap === null && !value.failed), 'old account must be hidden in every render before effects settle');
 const obsolete = pending.shift();
 const backendChange = await render(second, 'account-b');
 check(backendChange.every(value => value.snap === null), 'old backend must be hidden synchronously');
 check(obsolete.signal.aborted, 'old backend request must abort');
 const fresh = pending.shift();
 await finish(obsolete, 'late-a');
 check(current.snap === null, 'transport ignoring abort must not publish');
 await finish(fresh, 'b');
 check(current.snap?.scope === 'b', 'new scope result must publish');
 let refreshing;
 await act(async () => { refreshing = current.refresh(); });
 const failed = pending.shift();
 await act(async () => { failed.resolve({ kind: 'error', error: { code: 'READ_FAILED', message: 'Unavailable' } }); await refreshing; });
 check(current.snap?.scope === 'b' && current.loadError, 'same-scope failed refresh must retain verified snapshot and expose failure');
 const disabled = await render(second, 'account-b', false);
 check(disabled.every(value => value.snap === null && !value.failed), 'disabled hook must synchronously hide snapshot and error');
 const reenabled = await render(second, 'account-b');
 check(reenabled.every(value => value.snap === null && !value.failed), 're-enabling must start without prior snapshot');
 const factory = '0x' + '01'.repeat(20);
 const account = '0x' + '02'.repeat(20);
 const live = { factory, chainId: 31337, block: { number: 10, hash: 'old' } };
 pending.shift();
 await render(second, account);
 await act(async () => pending.shift().resolve({kind:'ok', value:{ scope: 'live', live }}));
 const confirmed = { account, factory, chainId: 31337, block: { number: 12, hash: 'new' } };
 await act(async () => publishLaunchEvidence({state:'verified', evidence:{...confirmed, account:'other'}}));
 check(!pending.length, 'another wallet cannot invalidate the current read');
 await act(async () => publishLaunchEvidence({state:'verified', evidence:confirmed}));
 check(pending.length === 1, 'confirmation must start a background read');
 const didResume = await Promise.race([current.refresh().then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 100))]);
 check(didResume && pending.length === 1, 'launch navigation must not wait for a delayed refresh');
 await act(async () => pending.shift().resolve({kind:'ok', value:{scope: 'lagged', live}}));
 check(current.snap.scope === 'live' && current.loadError, 'older reads must not supersede the verified block');
 await act(async () => publishLaunchEvidence({state:'reorged', evidence:confirmed}));
 check(current.snap === null, 'reorg invalidates the previously verified snapshot immediately');
 const disconnected = await render(second, undefined);
 check(disconnected.every(value => value.snap === null && !value.failed), 'disconnect must hide wallet snapshot');
 await act(async () => root.unmount());
 document.documentElement.dataset.result = JSON.stringify({ passed: true, cases: 12 });
})().catch(error => { document.documentElement.dataset.result = JSON.stringify({ passed: false, message: String(error) }); });
`,
  },
  bundle: true,
  platform: "browser",
  format: "iife",
  write: false,
  define: { "process.env.NODE_ENV": '"development"', "process.env.NEXT_PUBLIC_UNIFIED_ASSET_DATA": '"true"' },
});
const source = bundle.outputFiles[0];
assert(source, "Browser test bundle is required");
/** Exercise the actual shell above the rollout switch. Both snapshot transports deliberately stall. */
async function recoveryBundle(unified: boolean) {
  const bundle = await build({
    stdin: { resolveDir: frontend, loader: "tsx", contents: `
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { id, keccak256 } from "ethers";
import { FusionView } from "./src/fusion/FusionView";
import { PortfolioView } from "./src/fusion/discover/PortfolioView";
import messages from "./src/fusion/i18n.json";
import { activityKey, loadActivityKeys, upsertActivity } from "./src/fusion/live/activity";
import { journalScope, readEntries, saveEntry } from "./src/fusion/live/journal";
import { resumeTransactions } from "./src/fusion/live/recovery";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const check = (ok, message) => { if (!ok) throw new Error(message); };
const account = "0x" + "11".repeat(20), other = "0x" + "22".repeat(20), factory = "0x" + "33".repeat(20);
const share = "0x" + "44".repeat(20), vault = "0x" + "55".repeat(20);
const block = { number: 10, hash: id("deployment"), timestamp: 1000 };
const mined = { number: 11, hash: id("confirmed"), timestamp: 1002 };
const tx = { from: account, to: factory, data: "0x12345678", value: 0n, chainId: 31337n,
  hash: id("submitted"), blockNumber: mined.number, blockHash: mined.hash };
const reader = {
  manifest: { chainId: 31337, deploymentBlock: block.number, contracts: { factory }, venue: "clanker", settlementToken: other, executionVersion: 2 },
  provider: {
    getNetwork: async () => ({ chainId: tx.chainId }),
    getBlock: async number => number === block.number ? block : mined,
    getTransactionReceipt: async hash => hash === tx.hash ? { ...tx, status: 1, logs: [] } : null,
    getTransaction: async hash => hash === tx.hash ? tx : null,
  },
};
(async () => {
  const scope = await journalScope(reader, account);
  if (!sessionStorage.seeded) {
    const result = await saveEntry(reader.provider, { id: id("operation"), scope, account, step: "claimRevenue",
      review: id("review"), started: Date.now(), block, expiresAt: 1100, active: id("reservation"),
      target: factory, value: tx.value, dataHash: keccak256(tx.data), hashes: [tx.hash], status: "pending" });
    check(result.kind === "ok", "pending journal write failed");
    const launch = await saveEntry(reader.provider, { id: id("launch"), scope, account, step: "create",
      review: id("launch review"), started: Date.now(), block, expiresAt: 1100, launch: { share, vault },
      target: factory, value: 0n, dataHash: id("calldata"), hashes: [id("created")], status: "confirmed", mined });
    check(launch.kind === "ok", "confirmed launch journal write failed");
    sessionStorage.seeded = "yes";
    document.documentElement.dataset.result = "seeded";
    return;
  }
  const status = async () => (await readEntries(reader.provider, scope)).find(row => row.id === id("operation"))?.status;
  check(await status() === "pending", "the submitted operation must survive reload");
  const calls = [], reads = new Set(), prompts = [];
  const request = method => prompts.push(method);
  window.ethereum = { request };
  const host = name => ({
    load: () => { reads.add("aggregate"); return new Promise(() => {}); },
    loadShell: () => { reads.add("unified"); return new Promise(() => {}); },
    resumeTransactions(address) { calls.push(name + address); resumeTransactions(reader, address); },
  });
  const first = host("first"), second = host("second");
  const root = createRoot(document.querySelector("main"));
  const render = (backend, address, isWrongNetwork = false) => act(async () => {
    root.render(<StrictMode><FusionView runtime={{ backend, liveBackend: reader,
      wallet: { address, isWrongNetwork, isConnected: !!address, connect: request, requestAccounts: request, switchChain: request },
      i18n: { locale: "en", t: key => key }, notify: {} }} /></StrictMode>);
  });
  const wake = event => act(async () => {
    (event === "visibilitychange" ? document : window).dispatchEvent(new Event(event));
  });
  const expectCalls = (...expected) => check(JSON.stringify(calls.splice(0)) === JSON.stringify(expected),
    "unexpected recovery calls, expected " + JSON.stringify(expected));
  await render(first, account);
  check(reads.size === 1 && reads.has(${unified ? '"unified"' : '"aggregate"'}), "the wrong snapshot transport ran");
  expectCalls("first" + account);
  for (let attempt = 0; attempt < 100 && await status() === "pending"; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  check(await status() === "confirmed", "the shell did not settle the pending receipt after reload");
  await render(first, account);
  expectCalls();
  await render(first, other);
  expectCalls("first" + other);
  await render(second, other);
  expectCalls("second" + other);
  Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
  await wake("focus");
  expectCalls();
  delete navigator.onLine;
  await wake("online");
  expectCalls("second" + other);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  await wake("visibilitychange");
  expectCalls();
  delete document.visibilityState;
  await wake("visibilitychange");
  expectCalls("second" + other);
  await wake("focus");
  expectCalls("second" + other);
  await render(second, account, true);
  await wake("focus");
  await render(second, undefined);
  await wake("online");
  expectCalls();
  await render(second, account);
  expectCalls("second" + account);
  await act(async () => root.unmount());
  await wake("focus");
  await wake("visibilitychange");
  await wake("online");
  expectCalls();
  check(location.pathname === "/launch", "automatic recovery redirected the current page");

  // Only the journal can restore the confirmed launch summary after reload.
  const key = activityKey(scope);
  const summary = { kind: "create", tracked: true, status: "confirmed", marketToken: share, block: mined.number, at: Date.now() };
  upsertActivity(activityKey(await journalScope(reader, other)), { ...summary, hash: id("other wallet") });
  const invalid = [{ status: "pending" }, { status: "reorged" }, { status: "mined" }, { tracked: false },
    { kind: "quickBuy" }, { block: undefined }, { block: -1 }, { block: 1.5 }, { marketToken: "0x" + "00".repeat(20) }];
  invalid.forEach((change, i) => upsertActivity(key, { ...summary, hash: id("invalid" + i), ...change }));
  const live = { account, factory, chainId: 31337, markets: [], warnings: [], quote: { symbol: "USD" },
    activityKeys: await loadActivityKeys([reader], account) };
  const opened = [];
  const portfolio = createRoot(document.querySelector("main"));
  const renderActivity = address => act(async () => portfolio.render(<PortfolioView ctx={{
    snap: { live }, ui: { t: key => messages.en[key] }, wallet: { isConnected: true, address },
    open: (token, identity) => opened.push({ token, ...identity }),
  }} />));
  await renderActivity(other);
  check(!document.querySelector("button"), "stale wallet offered an Open action");
  await renderActivity(account);
  const actions = document.querySelectorAll("button");
  check(actions.length === 1 && actions[0].textContent === "Open market"
    && actions[0].parentElement.textContent.includes(id("created")), "only the recovered launch may be opened");
  check(!opened.length, "Activity opened the launch automatically");
  actions[0].click();
  check(opened.length === 1 && opened[0].token === share && opened[0].address === share
    && opened[0].chainId === live.chainId, "Open did not use the recovered share and execution chain");
  upsertActivity(key, { ...summary, hash: id("created"), status: "reorged" });
  actions[0].click();
  check(opened.length === 1, "a late reorg did not invalidate the rendered action");
  await act(async () => portfolio.unmount());
  check(prompts.length === 0, "recovery prompted the wallet");
  document.documentElement.dataset.result = "confirmed";
})().catch(error => { document.documentElement.dataset.result = String(error); });
` },
    tsconfig: path.join(frontend, "tsconfig.json"),
    bundle: true, platform: "browser", format: "iife", jsx: "automatic", write: false,
    define: { "process.env.NODE_ENV": '"development"', "process.env.NEXT_PUBLIC_UNIFIED_ASSET_DATA": JSON.stringify(String(unified)) },
  });
  return bundle.outputFiles[0].text;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.on("pageerror", error => console.error(error.message));
  await page.setContent('<!doctype html><div id="root"></div>');
  await page.addScriptTag({ content: source.text });
  await page.waitForFunction(() => document.documentElement.dataset.result !== undefined);
  const result = await page.evaluate(() => document.documentElement.dataset.result);
  assert.equal(result, JSON.stringify({ passed: true, cases: 12 }));
  console.log("PASS shell snapshot ownership: account, backend, late read, same-scope refresh, disable, re-enable, verified launch, RPC lag and disconnect.");
  await page.close();
  for (const unified of [false, true]) {
    const source = await recoveryBundle(unified);
    const recovery = await browser.newPage();
    const errors: string[] = [];
    recovery.on("pageerror", error => errors.push(error.message));
    await recovery.route("http://shell.test/**", route => route.request().isNavigationRequest()
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html><main></main>" })
      : route.fulfill({ status: 503 }));
    await recovery.goto("http://shell.test/launch");
    for (const expected of ["seeded", "confirmed"]) {
      if (expected === "confirmed") await recovery.reload();
      await recovery.addScriptTag({ content: source });
      await recovery.waitForFunction(() => document.documentElement.dataset.result !== undefined);
      assert.equal(await recovery.evaluate(() => document.documentElement.dataset.result), expected);
    }
    assert.deepEqual(errors, []);
    await recovery.close();
    console.log(`PASS automatic read-only journal recovery after reload, lifecycle and cleanup with unified catalog ${unified ? "on" : "off"}.`);
  }
} finally {
  await browser.close();
}

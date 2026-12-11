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
} finally {
  await browser.close();
}

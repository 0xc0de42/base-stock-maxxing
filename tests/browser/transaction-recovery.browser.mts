import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { id, Interface } from "ethers";
import type { AbstractProvider, Signer } from "ethers";
import type { Reader, ReviewedStep } from "../../frontend/src/fusion/live/journal.ts";

declare global {
  interface Window {
    tracked: typeof import("../../frontend/src/fusion/live/recovery.ts") & typeof import("../../frontend/src/fusion/live/journal.ts")
      & typeof import("../../frontend/src/fusion/live/stepFailure.ts");
  }
}

const bundle = await build({
  stdin: {
    resolveDir: new URL("../../frontend/src/fusion/live/", import.meta.url).pathname,
    contents: 'export * from "./journal"; export * from "./recovery"; export * from "./stepFailure";',
  },
  platform: "browser", bundle: true, format: "iife", globalName: "tracked", write: false,
});
const token = "0x1111111111111111111111111111111111111111";
const factory = "0x2222222222222222222222222222222222222222";
const account = "0x3333333333333333333333333333333333333333";
const block = { number: 10, hash: id("review"), timestamp: 1000 };
const mined = { number: 11, hash: id("mined"), timestamp: 1002 };
const erc = new Interface(["function approve(address,uint256)", "event Approval(address indexed owner,address indexed spender,uint256 amount)"]);
const review: ReviewedStep = {
  account, review: id("review terms"), step: "approval", block, expiresAt: 1120,
  call: { to: token, data: erc.encodeFunctionData("approve", [factory, 25n]), value: 0n },
};
const encoded = erc.encodeEventLog("Approval", [account, factory, 25n]);
const hash = id("submitted");
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext();
  // tsx preserves local function names. Supply its tiny helper in the separate page realm.
  await context.addInitScript({ content: "globalThis.__name = (fn) => fn;" });
  const origin = "http://localhost:4765/";
  await context.route(origin, route => route.fulfill({ contentType: "text/html", body: "<main>Test</main>" }));
  const page = await context.newPage();
  const tab = await context.newPage();
  const inspect = async (pageToUse: typeof page, mode: "submit" | "conflict" | "recover" | "reorg" | "storage") => {
    await pageToUse.addScriptTag({ content: bundle.outputFiles[0].text });
    return pageToUse.evaluate(async ({ mode, review, factory, token, hash, encoded, mined }) => {
      const { trackedTransaction, trackedValue, recoverTransactions, journalScope, readEntries } = window.tracked;
      const { account, block, call } = review;
      const tx = { ...call, nonce: 3, hash, chainId: 31337n, from: account, blockHash: mined.hash, blockNumber: mined.number };
      const receipt = { ...tx, status: 1, logs: [{ ...encoded, address: token }] };
      const provider = {
        getNetwork: async () => ({ chainId: 31337n }),
        getTransactionCount: async () => 3,
        getBlock: async (tag: number | string) => tag === 11 ? { ...mined, hash: mode === "reorg" ? block.hash : mined.hash } : block,
        getTransactionReceipt: async () => mode === "recover" ? receipt : null,
        getTransaction: async () => tx,
      } as unknown as AbstractProvider;
      const reader: Reader = { provider, manifest: { schemaVersion: 1, executionVersion: 2, issuanceModel: "deposit",
        chainId: 31337, deploymentBlock: 10, contracts: { factory, executor: factory, implementation: token }, settlementToken: token } };
      let failure = "";
      const messages: string[] = [];
      if (mode === "storage") Object.defineProperty(window, "indexedDB", { value: undefined });
      if (mode === "submit" || mode === "conflict" || mode === "storage") {
        const signer = {
          provider, getAddress: async () => account,
          sendTransaction: async () => {
            localStorage.setItem("writes", String(Number(localStorage.getItem("writes")) + 1));
            return { hash, nonce: 3, wait: async () => { throw new Error("Temporary RPC outage"); } };
          },
        } as unknown as Signer;
        try {
          const tracked = await trackedTransaction({ reader, intent: { ...review, review: mode === "conflict" ? block.hash : review.review },
            signer, progress: p => { if (p.message) messages.push(p.message); } });
          if (tracked.kind === "error") failure = tracked.error.message;
        } catch (error) { failure = error instanceof Error ? error.message : "unexpected error"; }
      } else await trackedValue(await recoverTransactions(reader, account));
      const history = await readEntries(provider, await trackedValue(await journalScope(reader, account)));
      return { writes: localStorage.getItem("writes"), failure, status: history[0]?.status, hashes: history[0]?.hashes, count: history.length,
        ...(mode === "storage" && { messages }) };
    }, { mode, review, factory, token, hash, encoded, mined } as const);
  };
  await Promise.all([page.goto(origin), tab.goto(origin)]);
  const submitted = await inspect(page, "submit");
  assert.equal(submitted.status, "pending");
  assert.match(submitted.failure, /Tracking continues/);
  const conflict = await inspect(tab, "conflict");
  assert.match(conflict.failure, /unresolved/);
  assert.equal(conflict.writes, "1");
  await page.reload();
  assert.deepEqual(await inspect(page, "recover"), { writes: "1", failure: "", status: "confirmed", hashes: [hash], count: 1 });
  await page.reload();
  assert.deepEqual(await inspect(page, "reorg"), { writes: "1", failure: "", status: "reorged", hashes: [hash], count: 1 });
  const unavailable = await context.newPage();
  await unavailable.goto(origin);
  const fallback = await inspect(unavailable, "storage");
  assert.equal(fallback.status, "pending");
  assert.deepEqual(fallback.hashes, [hash]);
  assert.match(fallback.messages?.[0] ?? "", /recovery across tabs or reloads is unavailable/);
  assert.ok(fallback.messages?.some(message => message.includes(hash)), "known hash remains visible when persistence fails");
  console.log("PASS Chromium IndexedDB persistence, cross-tab exclusion, read-only recovery after reload, reorg invalidation, and visible storage-failure hash fallback with simulated RPC.");
} finally { await browser.close(); }

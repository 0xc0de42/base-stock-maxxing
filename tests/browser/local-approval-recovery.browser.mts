import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { id, Interface, keccak256 } from "ethers";
import type { AbstractProvider, Signer } from "ethers";
import type { Entry, Reader, ReviewedStep } from "../../frontend/src/fusion/live/journal.ts";

declare global {
  interface Window {
    recoveryTest: typeof import("../../frontend/src/fusion/live/journal.ts")
      & typeof import("../../frontend/src/fusion/live/recovery.ts")
      & typeof import("../../frontend/src/fusion/live/stepFailure.ts")
      & typeof import("../../frontend/src/fusion/live/units.ts");
  }
}

const stage = "https://stage.example.test";
const bundle = await build({
  define: { "process.env.NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN": JSON.stringify(stage) },
  stdin: { resolveDir: new URL("../../frontend/src/fusion/live/", import.meta.url).pathname,
    contents: 'export * from "./journal"; export * from "./recovery"; export * from "./stepFailure"; export * from "./units";' },
  bundle: true, platform: "browser", format: "iife", globalName: "recoveryTest", write: false,
});
const origin = "http://localhost:3000";
const hash = id("queued approval");
const account = "0x1111111111111111111111111111111111111111";
const factory = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const block = { number: 10, timestamp: 10, hash: id("anchor") };
const data = new Interface(["function approve(address,uint256)"]).encodeFunctionData("approve", [factory, 50n]);
const proof = { status: "removed", chainId: 31337, hash, sender: account, target: token, nonce: 24, droppedHash: hash, nextNonce: 1,
  dataHash: keccak256(data), deploymentBlock: block.number, deploymentHash: block.hash,
  blockNumber: block.number, blockHash: block.hash };
const browser = await chromium.launch();
try {
  for (const scenario of ["stage-removed", "stage-local-proof", "stage-other-hash", "stage-pool-conflict", "dropped", "wrong-drop", "no-gap", "wrong-data", "remote", "pending", "mined", "public-chain", "no-proof", "wrong-nonce", "wrong-fork", "wrong-sender"]) {
    const page = await browser.newPage();
    await page.addInitScript({ content: "globalThis.__name = (fn) => fn;" });
    const site = scenario.startsWith("stage-") ? stage : scenario === "remote" ? "https://example.test" : origin;
    await page.route(site + "/**", route => route.fulfill({ contentType: "text/html", body: "<html></html>" }));
    await page.route(url => url.pathname === "/api/local-approval-repair", async route => {
      assert.equal(route.request().method(), "GET");
      assert.equal(route.request().url(), site + "/api/local-approval-repair?hash=" + hash);
      await route.fulfill({
        status: scenario === "no-proof" ? 404 : 200, json: { ...proof,
          ...(site === stage && scenario !== "stage-local-proof" && { mode: "operator", droppedHash: undefined,
            poolBefore: 1, poolAfter: scenario === "stage-pool-conflict" ? 1 : 0 }),
          ...(scenario === "stage-other-hash" && { hash: id("other") }),
          ...(scenario === "wrong-drop" && { droppedHash: id("other") }),
          ...(scenario === "no-gap" && { nextNonce: 24 }),
          ...(scenario === "wrong-data" && { dataHash: id("wrong approval") }),
          ...(scenario === "wrong-nonce" && { nonce: 1 }),
          ...(scenario === "wrong-fork" && { deploymentHash: id("different deployment") }),
          ...(scenario === "wrong-sender" && { sender: factory }) },
      });
    });
    await page.goto(site + "/?forgetLocalApproval=" + hash);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const result = await page.evaluate(async ({ scenario, account, token, factory, data, hash, block, proof }) => {
      const { journalScope, saveEntry, readEntries, hashValue, trackedTransaction, trackedValue } = window.recoveryTest;
      const chainId = scenario === "public-chain" ? 8453 : 31337;
      const provider = {
        getNetwork: async () => ({ chainId: BigInt(chainId) }),
        getTransactionCount: async () => 1,
        getBlock: async () => block,
        getTransactionReceipt: async () => scenario === "mined" ? { hash, blockNumber: block.number, blockHash: block.hash } : null,
        getTransaction: async () => scenario === "pending" ? { hash } : null,
      } as unknown as AbstractProvider;
      const reader: Reader = { provider, manifest: { schemaVersion: 1, executionVersion: 2, issuanceModel: "deposit",
        chainId, deploymentBlock: block.number, contracts: { factory, executor: factory, implementation: token }, settlementToken: token } };
      const scope = await trackedValue(await journalScope(reader, account));
      const active = hashValue([scope, "approval", token]);
      const row: Entry = { id: hashValue("old"), scope, account, review: hashValue("previous"), step: "approval",
        block, expiresAt: 100, started: 1, target: token, dataHash: proof.dataHash, value: 0n, nonceHint: 1,
        nonce: 24, hashes: [hash], status: "pending", active };
      await saveEntry(provider, row, "claim");
      const before = await readEntries(provider, scope);
      history.replaceState(null, "", "/");
      const request: ReviewedStep = { account, review: hashValue("fresh"), step: "approval", block, expiresAt: 100,
        call: { to: token, data, value: 0n } };
      let prompts = 0;
      const signer = { provider, getAddress: async () => account, sendTransaction: async () => {
        prompts++;
        throw Object.assign(new Error("rejected"), { code: 4001 });
      } } as unknown as Signer;
      await trackedTransaction({ reader, intent: request, signer, progress: () => {} }).catch((error: unknown) => {
        if (!(error instanceof Error)) throw error;
      });
      const rows = await readEntries(provider, scope);
      const stale = await saveEntry(provider, row, "reject");
      return { before: before[0]?.active === active, prompts, count: rows.length, locked: rows[0]?.active === active,
        status: rows[0]?.status, hashes: rows[0]?.hashes, stale: stale.kind };
    }, { scenario, account, token, factory, data, hash, block, proof } as const);
    const dropped = scenario === "dropped" || scenario === "stage-removed";
    assert.deepEqual(result, { before: true, prompts: scenario === "dropped" ? 1 : 0, count: 1, locked: !dropped,
      status: dropped ? "cancelled" : "pending", hashes: [hash], stale: "error" }, scenario);
    await page.close();
  }
} finally { await browser.close(); }

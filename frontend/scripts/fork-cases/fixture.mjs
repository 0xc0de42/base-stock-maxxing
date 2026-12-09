import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { JsonRpcProvider } from "ethers";
import pin from "../../../contracts/config/base-fork.json" with { type: "json" };

const frontend = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);
const json = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v, 2);

export async function loadLiveLibrary() {
  const { outputFiles } = await build({ bundle: true, platform: "node", format: "cjs", packages: "external", write: false,
    stdin: { resolveDir: frontend, contents: ["backend", "originalLaunch", "launchReceipt", "units", "valuation",
      "venues/clanker", "quickBuy", "demoPopulation"].map(name => 'export * from "./src/fusion/live/' + name + '";').join("\n") } });
  const mod = { exports: {} };
  Function("require", "module", "exports", outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

function local(value) {
  const u = new URL(value);
  assert(u.protocol === "http:" && u.hostname === "127.0.0.1" && u.href === u.origin + "/", "Select a bare local QA origin");
  return u;
}

/** A disposable fixture is restored even if a case fails. Keep exclusive access during the run. */
export async function forkCase(id, action, expected, run) {
  const origin = local(process.env.FRONTEND_URL);
  const walletUrl = local(process.env.LOCAL_BASE_RPC_URL);
  const dir = path.resolve(process.env.EVIDENCE_DIR || path.join("test-results", id));
  await mkdir(dir, { recursive: true });
  const rpc = new JsonRpcProvider(walletUrl.href, undefined, { cacheTimeout: -1, pollingInterval: 150 });
  const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, { cacheTimeout: -1 });
  const result = { id, action, expected, status: "failed", transactions: [],
    revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: frontend, encoding: "utf8" }).trim() };
  let snapshot, browser;
  try {
    const { configured, manifest, localWalletRpc } = await (await fetch(new URL("/api/config", origin))).json();
    assert(configured && manifest.chainId === pin.chainId && local(localWalletRpc).href === walletUrl.href);
    assert.equal((await rpc.getNetwork()).chainId, BigInt(pin.chainId));
    assert.equal((await rpc.send("anvil_nodeInfo", [])).forkConfig?.forkBlockNumber, pin.blockNumber);
    assert.equal((await rpc.getBlock(pin.blockNumber))?.hash, pin.blockHash);
    const anchor = await rpc.getBlock(manifest.deploymentBlock);
    assert(anchor?.hash && (await app.getBlock(anchor.number))?.hash === anchor.hash);
    const tip = await rpc.getBlock("latest");
    assert(tip?.hash && (await app.getBlock(tip.number))?.hash === tip.hash);
    result.fixture = { number: tip.number, hash: tip.hash, upstreamHash: pin.blockHash, deploymentHash: anchor.hash };
    snapshot = await rpc.send("evm_snapshot", []);
    await rpc.send("evm_setNextBlockTimestamp", [tip.timestamp + 1]);
    await rpc.send("evm_mine", []);
    const lib = await loadLiveLibrary();
    const venue = { ...lib.clankerVenue, async prepareLaunch(context, draft) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await lib.clankerVenue.prepareLaunch(context, draft, new URL("/api/clanker/prepare", origin).href);
        } catch (error) {
          if (attempt >= 4) throw error;
          if (error.code === "CLANKER_LIMIT") await new Promise(resolve => setTimeout(resolve, 60000));
          else if (error.code !== "SALT_SEARCH_EXHAUSTED" || draft.salt) throw error;
        }
      }
    } };
    const signer = i => rpc.getSigner(i);
    const backend = i => new lib.LiveBackend(manifest, rpc, () => signer(i), venue);
    async function page() {
      browser ??= await chromium.launch();
      const context = await browser.newContext();
      const tab = await context.newPage();
      tab.setDefaultTimeout(60000);
      return tab;
    }
    await run({ origin, dir, manifest, rpc, app, result, lib, signer, backend, page });
    if (result.status !== "blocked") result.status = "passed";
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    try {
      if (browser) await browser.close();
      if (snapshot) assert.equal(await rpc.send("evm_revert", [snapshot]), true);
    } finally {
      await writeFile(path.join(dir, "result.json"), json(result) + "\n");
      rpc.destroy();
      app.destroy();
    }
  }
}

"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import { acceptedInput, normalizePicks } from "../../../frontend/src/fusion/index/client";
import { build } from "esbuild";
import ethers = require("ethers");
const fork = require("../../../contracts/config/base-fork.json");
const root = path.resolve(__dirname, "../../..");
const frozen = require("../../fixtures/tooling/population-v1.json");
// Keep the production persistence/identity code; replace only chain interactions.
const compilation = build({
  entryPoints: [path.join(root, "scripts/demo/populate-index-demo.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
  plugins: [
    {
      name: "read-only-chain",
      setup(build) {
        build.onLoad({ filter: /fusion\/index\/client\.ts$/ }, () => ({
          contents:
            'export const { acceptedInput, IndexClient, normalizePicks } = require("fusion-test-fixture");',
          loader: "js",
        }));
      },
    },
  ],
});
async function fixture(t: test.TestContext, changedHead = false) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "fusion journal "));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const data = structuredClone(frozen);
  fs.writeFileSync(path.join(state, "run.json"), JSON.stringify(data.run));
  for (const [name, journal] of Object.entries(data.slots))
    fs.writeFileSync(path.join(state, name), JSON.stringify(journal));
  const calls: string[] = [],
    blocks = new Map([
      [fork.blockNumber, { hash: fork.blockHash }],
      [data.head.number, data.head],
      ["pending", data.head],
    ]);
  class JsonRpcProvider {
    async getNetwork() {
      return { chainId: 31337n };
    }
    async getSigner(index: number) {
      return {
        address: index === 2 ? data.run.creatorAddress : data.run.traderAddress,
      };
    }
    async getBlock(number: string | number) {
      return blocks.get(number);
    }
    async getTransactionReceipt() {
      calls.push("receipt");
      return null;
    }
    async send() {
      calls.push("write");
      throw new Error("Unexpected RPC write");
    }
    destroy() {
      calls.push("destroy");
    }
  }
  const routes: string[] = [];
  class IndexClient {
    async block() {
      return data.head;
    }
    async validate() {}
    async route(asset: string, block: unknown) {
      assert.deepEqual(block, data.head);
      routes.push(asset.toLowerCase());
    }
    async unchanged(block: unknown) {
      assert.deepEqual(block, data.head);
      if (changedHead) throw new Error("Preflight block changed");
    }
    async prepareCreate() {
      calls.push("create");
      throw new Error("Unexpected creation");
    }
    async prepareDeposit() {
      calls.push("deposit");
      throw new Error("Unexpected deposit");
    }
  }
  const loaded = {
    exports: {} as typeof import("../../../scripts/demo/populate-index-demo"),
  };
  Function(
    "require",
    "module",
    "exports",
    (await compilation).outputFiles[0].text,
  )(
    (name: string) =>
      name === "ethers"
        ? { ...ethers, JsonRpcProvider, Contract: class {} }
        : name === "fusion-test-fixture"
          ? { acceptedInput, IndexClient, normalizePicks }
          : require(name),
    loaded,
    loaded.exports,
  );
  return {
    state,
    routes,
    calls,
    blocks,
    run: () =>
      loaded.exports.populateIndexDemo(
        {
          manifest: data.run.manifest,
          localWalletRpc: "http://127.0.0.1:18546",
        },
        new URL("http://127.0.0.1:13001"),
        new URL("http://127.0.0.1:18546"),
        { state, workflow: "e2e", history: 2, live: 0, readConcurrency: 2, batchStallMs: 1 },
      ),
  };
}
function snapshot(state: string) {
  return Object.fromEntries(
    fs
      .readdirSync(state)
      .sort()
      .map((name) => [name, fs.readFileSync(path.join(state, name), "utf8")]),
  );
}
test("fresh route checks use distinct assets and reject a changed head before journaling or signing", async (t) => {
  const f = await fixture(t, true);
  for (const name of fs.readdirSync(f.state))
    fs.unlinkSync(path.join(f.state, name));
  await assert.rejects(f.run(), /Preflight block changed/);
  assert(f.routes.length > 1);
  assert.equal(new Set(f.routes).size, f.routes.length);
  assert.deepEqual(snapshot(f.state), {});
  assert(!f.calls.some((call) => ["write", "create", "deposit"].includes(call)));
});
test("version-one completed population journals resume without transactions or changing stored decimal strings", async (t) => {
  const f = await fixture(t),
    before = snapshot(f.state);
  await f.run();
  assert.deepEqual(snapshot(f.state), before);
  assert.deepEqual(f.calls, ["destroy", "destroy"]);
});
test("corrupt population JSON and changed checkpoint hashes reject and release the runner lock", async (t) => {
  const f = await fixture(t),
    file = path.join(f.state, "D0001.json");
  fs.writeFileSync(file, '{"complete":');
  await assert.rejects(f.run(), SyntaxError);
  assert(!fs.existsSync(path.join(f.state, "runner.lock")));
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...frozen.slots["D0001.json"],
      blockHash: "0x" + "cc".repeat(32),
    }),
  );
  await assert.rejects(f.run(), /Completed receipt block changed/);
  assert(!fs.existsSync(path.join(f.state, "runner.lock")));
  assert(
    !f.calls.some((call) => ["write", "create", "deposit"].includes(call)),
  );
});
test("population refuses mismatched run identity and an existing runner lock", async (t) => {
  const f = await fixture(t),
    file = path.join(f.state, "run.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ ...frozen.run, identity: "changed" }),
  );
  await assert.rejects(f.run(), /Journal does not match/);
  const lock = path.join(f.state, "runner.lock");
  fs.writeFileSync(lock, "another-process");
  await assert.rejects(f.run(), /already active/);
  assert.equal(fs.readFileSync(lock, "utf8"), "another-process");
});
test("unconfirmed creation and deposit journals refuse replay rather than submitting again", async (t) => {
  const f = await fixture(t),
    file = path.join(f.state, "D0001.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ symbol: "D0001", creationHash: "0x" + "01".repeat(32) }),
  );
  await assert.rejects(f.run(), /Interrupted unconfirmed creation/);
  fs.writeFileSync(
    file,
    JSON.stringify({
      symbol: "D0001",
      creation: "0x" + "01".repeat(32),
      depositPending: true,
      depositHash: "0x" + "02".repeat(32),
    }),
  );
  await assert.rejects(f.run(), /Interrupted unconfirmed deposit/);
  assert(!fs.existsSync(path.join(f.state, "runner.lock")));
  assert.equal(f.calls.filter((call) => call === "receipt").length, 2);
  assert(
    !f.calls.some((call) => ["write", "create", "deposit"].includes(call)),
  );
});

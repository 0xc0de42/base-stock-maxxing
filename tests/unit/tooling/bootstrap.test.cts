"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import path = require("node:path");
import { spawnSync } from "node:child_process";
import { buildSync } from "esbuild";
const root = path.resolve(__dirname, "../../..");
const output = buildSync({
  entryPoints: [path.join(root, "scripts/demo/bootstrap.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
  write: false,
}).outputFiles[0].text;
function fixture(t: test.TestContext) {
  const base = path.join(root, "test-results");
  fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, "bootstrap failure "));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repo = path.join(directory, "fixture repo"),
    state = path.join(directory, "state");
  fs.mkdirSync(path.join(repo, "scripts/demo"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts/contracts"), { recursive: true });
  fs.mkdirSync(state);
  const trace = path.join(directory, "trace.jsonl");
  fs.writeFileSync(
    path.join(repo, "scripts/demo/settings.cts"),
    `module.exports = require(${JSON.stringify(path.join(root, "scripts/demo/settings.cts"))});`,
  );
  fs.writeFileSync(
    path.join(repo, "scripts/demo/funding.cts"),
    `const original = require(${JSON.stringify(path.join(root, "scripts/demo/funding.cts"))}); module.exports = {...original, prepareAccounts: async () => { require('node:fs').appendFileSync(${JSON.stringify(trace)}, 'WRITE\\n'); throw new Error('simulated interruption before account preparation'); }};`,
  );
  fs.writeFileSync(
    path.join(repo, "scripts/contracts/base-fork.cts"),
    `const wallets=require(${JSON.stringify(path.join(root, "scripts/demo/accounts.cts"))}).accounts(); module.exports.connectFork=async()=>({send:async method=>{if(method!=='eth_accounts')throw new Error('Unexpected write '+method);return wallets.map(w=>w.address)},getSigner:async index=>wallets[index],destroy:()=>require('node:fs').appendFileSync(${JSON.stringify(trace)},'destroy\\n')});`,
  );
  const entry = path.join(directory, "bootstrap.cjs");
  fs.writeFileSync(entry, output);
  return {
    state,
    trace,
    run: (args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, [entry, ...args], {
        cwd: directory,
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          DEMO_REPO_ROOT: repo,
          DEMO_STATE_DIR: state,
          DEMO_HISTORY: "6",
          DEMO_LIVE_COUNT: "0",
          ...env,
        },
      }),
  };
}
test("bootstrap pending marker refuses retry and preserves interrupted state without funding", (t) => {
  const f = fixture(t),
    marker = path.join(f.state, "bootstrap.pending.json");
  const pending = '{"phase":"fund","accounts":[]}\n';
  fs.writeFileSync(marker, pending);
  const child = f.run();
  assert.equal(child.status, 1);
  assert.match(child.stderr, /Bootstrap was interrupted/);
  assert.equal(fs.readFileSync(marker, "utf8"), pending);
  assert.equal(fs.readFileSync(f.trace, "utf8"), "destroy\n");
});
test("bootstrap refuses orphan deployment, missing deployment and verification of an uninitialized demo", (t) => {
  const f = fixture(t);
  const initial = f.run(["--verify"]);
  assert.equal(initial.status, 1);
  assert.match(initial.stderr, /has not completed/);
  fs.writeFileSync(path.join(f.state, "deployment.json"), "{}");
  const orphan = f.run();
  assert.equal(orphan.status, 1);
  assert.match(orphan.stderr, /without a completed bootstrap/);
  fs.unlinkSync(path.join(f.state, "deployment.json"));
  fs.writeFileSync(path.join(f.state, "bootstrap.json"), "{}");
  const missing = f.run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /manifest is missing/);
  assert.equal(fs.readFileSync(f.trace, "utf8"), "destroy\ndestroy\ndestroy\n");
});
test("bootstrap reserves a persistent marker before initialization and refuses a second attempt after failure", (t) => {
  const f = fixture(t),
    first = f.run();
  assert.equal(first.status, 1);
  assert.match(first.stderr, /simulated interruption/);
  const file = path.join(f.state, "bootstrap.pending.json");
  const bytes = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(bytes).phase, "prepare-accounts");
  const second = f.run();
  assert.equal(second.status, 1);
  assert.match(second.stderr, /Bootstrap was interrupted/);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
  assert.equal(fs.readFileSync(f.trace, "utf8"), "WRITE\ndestroy\ndestroy\n");
  assert(!fs.existsSync(path.join(f.state, "funding.json")));
});
test("bootstrap rejects a scenario exceeding fixed funding before initialization", (t) => {
  const f = fixture(t),
    child = f.run([], { DEMO_LIVE_COUNT: "1000000" });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /exceeds the fixed/);
  assert(!fs.existsSync(path.join(f.state, "bootstrap.pending.json")));
  assert.equal(fs.readFileSync(f.trace, "utf8"), "destroy\n");
});

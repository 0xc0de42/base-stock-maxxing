"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import { pathToFileURL } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { buildSync } from "esbuild";
const root = path.resolve(__dirname, "../../..");
function directory(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion module paths "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function isolatedEnv(extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.HARDHAT_CONFIG;
  delete env.BASE_RPC_URL;
  return env;
}
test("demo helpers load through CJS and ESM from a working directory containing spaces", async (t) => {
  const cwd = directory(t);
  const settings = path.join(root, "scripts/demo/settings.cts");
  const accounts = path.join(root, "scripts/demo/accounts.cts");
  const probe = `const a = require(${JSON.stringify(accounts)}); const s = require(${JSON.stringify(settings)}); console.log(JSON.stringify({count:a.accounts().length,usdc:a.assets.USDC.address,scenario:s.scenario({DEMO_HISTORY:"96", DEMO_LIVE_COUNT:"0"})}));`;
  const cjs = JSON.parse(
    execFileSync(process.execPath, ["-e", probe], { cwd, encoding: "utf8" }),
  );
  const esm = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import a from ${JSON.stringify(pathToFileURL(accounts).href)}; import s from ${JSON.stringify(pathToFileURL(settings).href)}; console.log(JSON.stringify({count:a.accounts().length,usdc:a.assets.USDC.address,scenario:s.scenario({DEMO_HISTORY:"96", DEMO_LIVE_COUNT:"0"})}));`,
      ],
      { cwd, encoding: "utf8" },
    ),
  );
  assert.deepEqual(esm, cjs);
  assert.equal(cjs.count, 20);
  assert.equal(cjs.usdc, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(cjs.scenario.history, 96);
});
test("esbuild demo helper bundle preserves JSON imports and public account derivation", (t) => {
  const cwd = directory(t),
    output = path.join(cwd, "demo bundle.cjs");
  const entry = path.join(root, "scripts/demo/accounts.cts");
  buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: output,
  });
  const actual = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "-e",
        `console.log(JSON.stringify(require(${JSON.stringify(output)}).accounts()))`,
      ],
      { cwd, encoding: "utf8" },
    ),
  );
  assert.deepEqual(actual, require(entry).accounts());
});
test("Hardhat resolves one contracts context from any cwd and restores configuration", (t) => {
  const cwd = directory(t),
    module = path.join(root, "scripts/contracts/hardhat-runtime.cts");
  const code = `const assert=require('node:assert/strict'); const {loadHardhat}=require(${JSON.stringify(module)}); const first=loadHardhat(); assert.equal(first,loadHardhat()); assert.equal(process.env.HARDHAT_CONFIG,undefined); console.log(first.config.paths.configFile);`;
  assert.equal(
    execFileSync(process.execPath, ["-e", code], {
      cwd,
      env: isolatedEnv(),
      encoding: "utf8",
    }).trim(),
    path.join(root, "contracts/hardhat.config.js"),
  );
  const rejected = spawnSync(
    process.execPath,
    ["-e", `require(${JSON.stringify(module)}).loadHardhat()`],
    {
      cwd,
      env: {
        ...isolatedEnv(),
        HARDHAT_CONFIG: path.join(cwd, "other.config.cjs"),
      },
      encoding: "utf8",
    },
  );
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /selects another project/);
});
test("CLI rejects unknown actions before running a service", () => {
  for (const [file, message] of [
    ["scripts/run.cts", /Use setup/],
    ["scripts/frontend.cts", /Expected dev/],
    ["scripts/demo/demo-local.cts", /Usage:/],
    ["scripts/demo/runtime.cts", /Use anvil/],
  ] as [string, RegExp][]) {
    const child = spawnSync(
      process.execPath,
      [path.join(root, file), "invalid-action"],
      { encoding: "utf8", timeout: 10000 },
    );
    assert.equal(child.status, 1, `${file}: ${child.stderr}`);
    assert.match(child.stderr, message);
  }
});

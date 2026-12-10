#!/usr/bin/env node
"use strict";
import { spawnSync } from "node:child_process";
import path = require("node:path");
const root = path.resolve(__dirname, "..");
require("./environment.cts").loadEnvironment();
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
function run(directory: string, args: readonly string[], env = {}) {
  const result = spawnSync(npm, args, {
    cwd: path.join(root, directory),
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
function test() {
  run(".", ["run", "typecheck:tools"]);
  run("contracts", ["run", "validate"]);
  run("frontend", ["run", "typecheck"]);
  run("frontend", ["test"]);
  run(".", ["run", "test:tooling"]);
  run(".", ["run", "repo:check"]);
  run("frontend", ["run", "test:chain"]);
  run("frontend", ["run", "test:native-chain"]);
}
switch (process.argv[2]) {
  case "setup":
    run(".", ["ci"]);
    run("contracts", ["ci"]);
    run("frontend", ["ci"]);
    break;
  case "compile":
    run("contracts", ["run", "compile"]);
    break;
  case "dev":
    run("frontend", ["run", "dev", "--", ...process.argv.slice(3)]);
    break;
  case "build":
    run("frontend", ["run", "build"]);
    break;
  case "start":
    run("frontend", ["run", "start", "--", ...process.argv.slice(3)]);
    break;
  case "test":
    test();
    break;
  case "validate":
    test();
    run("frontend", ["run", "build"]);
    break;
  default:
    throw new Error("Use setup, compile, dev, build, start, test or validate.");
}

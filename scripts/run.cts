#!/usr/bin/env node
"use strict";
import { spawn, spawnSync } from "node:child_process";
import path = require("node:path");
const root = path.resolve(__dirname, "..");
if (["dev", "start"].includes(process.argv[2])) require("./environment.cts").loadEnvironment();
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
async function serve(action: "dev" | "start") {
  const {preflight}=await import("../backend/src/startup.js");
  for (const role of ["backend","frontend"] as const) {
    const checked=await preflight(role,process.env);
    if (checked.kind==="error") {
      console.error(role+".start.failed", checked.error);
      process.exitCode=1;
      return;
    }
  }
  const backend = spawn(process.execPath, action === "dev"
    ? ["--import", path.join(root, "scripts/register.mjs"), path.join(root, "backend/src/main.ts")]
    : [path.join(root, "backend/dist/server.cjs")], { cwd: root, stdio: "inherit", env: process.env });
  const frontend = spawn(process.execPath, ["--import", path.join(root, "scripts/register.mjs"),
    path.join(root, "scripts/frontend.cts"), action, ...process.argv.slice(3)], { cwd: root, stdio: "inherit", env: process.env });
  let stopping = false;
  const stop = () => { stopping = true; backend.kill("SIGTERM"); frontend.kill("SIGTERM"); };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);
  for (const child of [backend, frontend]) {
    child.once("error", (error: Error) => { console.error(error.message); process.exitCode = 1; stop(); });
    child.once("exit", code => { if (!stopping) { process.exitCode = code ?? 1; stop(); } });
  }
}
function startFailure(error:unknown) {
  console.error("startup.failed",error instanceof Error ? error.name : "Unexpected failure");
  process.exitCode=1;
}
function test() {
  run(".", ["run", "typecheck:backend"]);
  run(".", ["run", "typecheck:catalog"]);
  run(".", ["run", "test:catalog"]);
  run(".", ["run", "typecheck:tools"]);
  run("contracts", ["run", "validate"]);
  run("frontend", ["run", "typecheck"]);
  run("frontend", ["test"]);
  run(".", ["run", "test:tooling"]);
  run(".", ["run", "build:backend"]);
  run(".", ["run", "build:gateway"]);
  run(".", ["run", "repo:check"]);
  run("frontend", ["run", "test:chain"]);
  run("frontend", ["run", "test:native-chain"]);
  run(".", ["run", "test:index-chain"]);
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
    void serve("dev").catch(startFailure);
    break;
  case "build":
    run(".", ["run", "build:backend"]);
    run(".", ["run", "build:gateway"]);
    run("frontend", ["run", "build"]);
    break;
  case "start":
    void serve("start").catch(startFailure);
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

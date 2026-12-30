#!/usr/bin/env node
"use strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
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
      if (typeof checked.error!=="string") throw checked.error.cause;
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
/** Each suite id is reported to CI; scripts/ci/report-model.mts names and categorizes it. */
type SuiteGroup = "backend" | "contracts" | "frontend" | "tooling" | "integration";
const suiteGroups: readonly SuiteGroup[] = ["backend", "contracts", "frontend", "tooling", "integration"];
/** group: the validate.yml job that runs the suite with `validate <group>`. */
interface Suite { id: string; group: SuiteGroup; directory: string; args: readonly string[] }
const testSuites: readonly Suite[] = [
  { id: "typecheck:backend", group: "backend", directory: ".", args: ["run", "typecheck:backend"] },
  { id: "format:check:backend", group: "backend", directory: ".", args: ["run", "format:check:backend"] },
  { id: "lint:backend", group: "backend", directory: ".", args: ["run", "lint:backend"] },
  { id: "typecheck:catalog", group: "backend", directory: ".", args: ["run", "typecheck:catalog"] },
  { id: "test:catalog", group: "backend", directory: ".", args: ["run", "test:catalog"] },
  { id: "build:indexer", group: "backend", directory: ".", args: ["run", "build:indexer"] },
  { id: "build:reader", group: "backend", directory: ".", args: ["run", "build:reader"] },
  { id: "format:check:indexer", group: "backend", directory: ".", args: ["run", "format:check:indexer"] },
  { id: "lint:indexer", group: "backend", directory: ".", args: ["run", "lint:indexer"] },
  { id: "test:indexer", group: "backend", directory: ".", args: ["run", "test:indexer"] },
  { id: "test:baseline", group: "backend", directory: ".", args: ["run", "test:baseline"] },
  { id: "typecheck:tools", group: "tooling", directory: ".", args: ["run", "typecheck:tools"] },
  // The contracts package's validate script, one reported step at a time.
  { id: "contracts:check:abi", group: "contracts", directory: "contracts", args: ["run", "check:abi"] },
  { id: "contracts:export", group: "contracts", directory: "contracts", args: ["run", "export"] },
  { id: "contracts:test", group: "contracts", directory: "contracts", args: ["test"] },
  { id: "contracts:check:size", group: "contracts", directory: "contracts", args: ["run", "check:size"] },
  { id: "frontend:typecheck", group: "frontend", directory: "frontend", args: ["run", "typecheck"] },
  { id: "format:check:frontend", group: "frontend", directory: ".", args: ["run", "format:check:frontend"] },
  { id: "lint:frontend", group: "frontend", directory: ".", args: ["run", "lint:frontend"] },
  { id: "frontend:test", group: "frontend", directory: "frontend", args: ["test"] },
  { id: "test:tooling", group: "tooling", directory: ".", args: ["run", "test:tooling"] },
  { id: "build:backend", group: "backend", directory: ".", args: ["run", "build:backend"] },
  { id: "build:gateway", group: "backend", directory: ".", args: ["run", "build:gateway"] },
  { id: "repo:check", group: "tooling", directory: ".", args: ["run", "repo:check"] },
  { id: "test:index-chain", group: "integration", directory: ".", args: ["run", "test:index-chain"] },
];
const frontendBuild: Suite = { id: "frontend:build", group: "frontend", directory: "frontend", args: ["run", "build"] };
/** With FUSION_SUITE_REPORT set, append one JSON line per finished suite. */
function record(id: string, status: "passed" | "failed") {
  const file = process.env.FUSION_SUITE_REPORT;
  if (file) appendFileSync(file, JSON.stringify({ id, status }) + "\n");
}
function runSuite(suite: Suite) {
  const result = spawnSync(npm, suite.args, { cwd: path.join(root, suite.directory), stdio: "inherit", env: process.env });
  if (result.error) {
    record(suite.id, "failed");
    throw result.error;
  }
  if (result.status !== 0) {
    record(suite.id, "failed");
    process.exit(result.status || 1);
  }
  record(suite.id, "passed");
}
function test() {
  for (const suite of testSuites) runSuite(suite);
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
    run(".", ["run", "build:indexer"]);
    run(".", ["run", "build:reader"]);
    run("frontend", ["run", "build"]);
    break;
  case "start":
    void serve("start").catch(startFailure);
    break;
  case "test":
    test();
    break;
  case "validate": {
    // `validate` runs every suite; `validate <group>` runs one validate.yml job's suites.
    const group = process.argv[3];
    if (group === undefined) {
      test();
      runSuite(frontendBuild);
      break;
    }
    const selected = suiteGroups.find(candidate => candidate === group);
    if (!selected || process.argv.length > 4) throw new Error("Use validate or validate " + suiteGroups.join("|") + ".");
    for (const suite of [...testSuites, frontendBuild]) if (suite.group === selected) runSuite(suite);
    break;
  }
  default:
    throw new Error("Use setup, compile, dev, build, start, test or validate [group].");
}

"use strict";
import fs = require("node:fs");
import path = require("node:path");
import { spawnSync } from "node:child_process";
import { discover, inventory, compare } from "./inventory.cts";
const root = path.resolve(__dirname, "../..");
const suites: Record<
  string,
  { directory: string; cwd: string; accept?: (file: string) => boolean }
> = {
  catalog: { directory: "tests/unit/catalog", cwd: "." },
  frontend: { directory: "tests/unit/frontend", cwd: "frontend" },
  "frontend-live": {
    directory: "tests/unit/frontend",
    cwd: "frontend",
    accept: (file: string) => file.startsWith("live"),
  },
  demo: { directory: "tests/unit/demo", cwd: "." },
  tooling: { directory: "tests/unit/tooling", cwd: "." },
};
function main() {
  const [name, ...flags] = process.argv.slice(2);
  if (
    !suites[name] ||
    flags.some((flag) => flag !== "--update-baseline") ||
    flags.length > 1
  )
    throw new Error(
      "Usage: node scripts/testing/run-unit.cts catalog|frontend|frontend-live|demo|tooling [--update-baseline]",
    );
  const suite = suites[name],
    directory = path.join(root, suite.directory);
  const files = discover(directory, suite.accept);
  const results = path.join(root, "test-results");
  fs.mkdirSync(results, { recursive: true });
  const temporary = fs.mkdtempSync(path.join(results, "inventory-"));
  try {
    const report = path.join(temporary, "events.jsonl");
    const child = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        `--test-reporter=${path.join(__dirname, "inventory-reporter.cts")}`,
        `--test-reporter-destination=${report}`,
        ...files.map((file: string) => path.join(directory, file)),
      ],
      { cwd: path.join(root, suite.cwd), stdio: "inherit",
        env: {...process.env, RPC_REQUEST_TIMEOUT_MS:"15000", RPC_BATCH_MAX_COUNT:"20", RPC_BATCH_STALL_MS:"1", ROUTE_POLL_INTERVAL_MS:"150", RPC_MAX_IN_FLIGHT:"12", PUBLIC_APP_ORIGIN:"http://localhost:3000", FUSION_IDENTITY_DIRECTORY:path.join(temporary,"identities"), CATALOG_BACKEND_URL:"http://127.0.0.1:3001"} },
    );
    if (child.error) throw child.error;
    if (child.status !== 0) {
      process.exitCode = child.status || 1;
      return;
    }
    const actual = inventory(directory, files, fs.readFileSync(report, "utf8"));
    const baseline = path.join(
      root,
      "tests/baselines",
      `${name === "frontend-live" ? "frontend" : name}.json`,
    );
    if (flags.includes("--update-baseline")) {
      if (name === "frontend-live")
        throw new Error("Update the full frontend baseline instead.");
      fs.writeFileSync(baseline, JSON.stringify(actual, null, 2) + "\n");
      console.log(
        `Updated ${name} inventory: ${actual.files.length} files, ${actual.cases.length} cases. Review the baseline diff.`,
      );
    } else {
      const expected = JSON.parse(fs.readFileSync(baseline, "utf8"));
      if (name === "frontend-live") {
        expected.files = expected.files.filter((file: string) =>
          file.startsWith("live"),
        );
        expected.cases = expected.cases.filter((record: { file: string }) =>
          record.file.startsWith("live"),
        );
      }
      compare(expected, actual);
      console.log(
        `Verified ${name} inventory: ${actual.files.length} files, ${actual.cases.length} cases (including explicit skips).`,
      );
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

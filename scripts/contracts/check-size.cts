#!/usr/bin/env node
"use strict";
import fs = require("node:fs");
import path = require("node:path");
import crypto = require("node:crypto");
const hre = require("./hardhat-runtime.cts").loadHardhat();
import { NAMES } from "./export-artifacts.cts";

async function main() {
  const rows = [];
  for (const name of NAMES) {
    const a = await hre.artifacts.readArtifact(name);
    const runtimeBytes = (a.deployedBytecode.length - 2) / 2;
    const initCodeBytes = (a.bytecode.length - 2) / 2;
    const row = {
      contract: name,
      source: a.sourceName,
      runtimeBytes,
      initCodeBytes,
      runtimeLimit: 24576,
      initCodeLimit: 49152,
      runtimeHeadroom: 24576 - runtimeBytes,
      sourceSha256: crypto
        .createHash("sha256")
        .update(fs.readFileSync(a.sourceName))
        .digest("hex"),
    };
    if (
      !runtimeBytes ||
      runtimeBytes > row.runtimeLimit ||
      initCodeBytes > row.initCodeLimit
    ) {
      throw new Error(`${name}: empty or oversized contract`);
    }
    rows.push(row);
    console.log(
      `${name.padEnd(23)} runtime ${String(runtimeBytes).padStart(5)} / 24576, creation ${String(initCodeBytes).padStart(5)} / 49152`,
    );
  }
  fs.mkdirSync("validation", { recursive: true });
  fs.writeFileSync(
    path.join("validation", "contract-sizes.json"),
    JSON.stringify(
      {
        compiler: require("../../contracts/node_modules/solc").version(),
        evmVersion: "cancun",
        optimizerRuns: 200,
        viaIR: true,
        note: "Creation size excludes constructor arguments; deployment planner checks the complete init code.",
        contracts: rows,
      },
      null,
      2,
    ) + "\n",
  );
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});

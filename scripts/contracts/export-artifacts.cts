#!/usr/bin/env node
"use strict";
// Export only freshly compiled production artifacts. The source snapshot and
// creation/runtime hashes make release artifacts independently comparable.
import fs = require("node:fs");
import path = require("node:path");
import crypto = require("node:crypto");
import { keccak256 } from "ethers";
import { loadHardhat } from "./hardhat-runtime.cts";

const NAMES = Object.freeze([
  "FusionInventory",
  "V4Executor",
  "FusionExecutor",
  "IndexVault",
  "IndexFactory",
  "ClankerVault",
  "ClankerVaultFactory",
  "ClankerVaultExecution",
  "LocalClankerVaultFactory",
  "LocalClankerVaultExecution",
  "AeroStockExecutor",
  "VaultFeeEscrow",
  "VaultSavingsRecipient",
  "FusionStrategyFactory",
  "FusionStrategyVault",
  "FusionFeeAllocator",
  "AvantisStrategy",
  "ClankerFeeRecipient",
  "V3TwapGuard",
  "FusionVault",
  "FusionClankerAdapter",
  "FusionClankerFactory",
  "FusionUsdtRouter",
  "FusionQuickBuyRouter",
]);

async function exportArtifacts(checkOnly = false) {
  const hre = loadHardhat();
  const root = path.resolve(__dirname, "../../contracts");
  const directory = path.join(root, "dist");
  if (!checkOnly) fs.mkdirSync(directory, { recursive: true });
  const stale = new Set<string>();
  function emit(name: string, value: unknown) {
    const target = path.join(directory, name + ".json");
    const contents = JSON.stringify(value, null, 2) + "\n";
    if (checkOnly) {
      if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== contents)
        stale.add(name);
      return;
    }
    const temporary = target + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, contents);
    fs.renameSync(temporary, target);
  }
  const contracts: Record<
    string,
    {
      source: string;
      creationCodeHash: string;
      runtimeCodeHash: string;
      compilerInputs: Record<string, string>;
    }
  > = {};
  for (const name of NAMES) {
    const artifact = await hre.artifacts.readArtifact(name);
    const build = await hre.artifacts.getBuildInfo(
      `${artifact.sourceName}:${name}`,
    );
    if (
      !build ||
      build.solcVersion !== "0.8.39" ||
      build.input.settings.evmVersion !== "cancun"
    ) {
      throw new Error(
        `Missing pinned compiler build information for ${name}. Run npm run compile.`,
      );
    }
    const sources: Record<string, string> = {};
    // Incremental Hardhat jobs can include unrelated contracts from an earlier
    // build. solc metadata identifies the inputs that produced this artifact.
    const output = build.output.contracts[artifact.sourceName][name];
    for (const source of Object.keys(JSON.parse(output.metadata).sources)) {
      const row = build.input.sources[source];
      const filename = source.startsWith("@")
        ? path.join(root, "node_modules", source)
        : path.join(root, source);
      const content = fs.readFileSync(filename, "utf8");
      if (row.content !== content)
        throw new Error(
          `Stale compiler input ${source}; compile before export.`,
        );
      sources[source] = crypto
        .createHash("sha256")
        .update(content)
        .digest("hex");
    }
    emit(name, artifact);
    contracts[name] = {
      source: artifact.sourceName,
      creationCodeHash: keccak256(artifact.bytecode),
      runtimeCodeHash: keccak256(artifact.deployedBytecode),
      compilerInputs: sources,
    };
  }
  const metadata = {
    schemaVersion: 1,
    compiler: require("../../contracts/node_modules/solc").version(),
    evmVersion: "cancun",
    note: "Runtime hashes describe compiler bytecode templates; contracts with immutables have deployment-specific patched runtime code.",
    optimizerRuns: 200,
    viaIR: true,
    contracts,
  };
  emit("manifest", metadata);
  if (checkOnly) {
    const expected = new Set(["manifest", ...NAMES]);
    for (const file of fs.existsSync(directory) ? fs.readdirSync(directory) : []) {
      if (file.endsWith(".json") && !expected.has(file.slice(0, -5)))
        stale.add(file);
    }
    if (stale.size) {
      console.error("Stale contracts/dist exports:", [...stale].join(", "));
      console.error("Run npm --prefix contracts run export and remove obsolete artifacts.");
      process.exitCode = 1;
    } else {
      console.log(`Verified ${NAMES.length} production artifacts and manifest.`);
    }
    return metadata;
  }
  console.log(
    `Exported ${NAMES.length} production artifacts from the current pinned compiler inputs.`,
  );
  return metadata;
}
if (require.main === module)
  exportArtifacts(process.argv.includes("--check")).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
export { exportArtifacts, NAMES };

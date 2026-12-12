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
  "CctpUsdcDispatcher",
  "ClankerFeeRecipient",
  "V3TwapGuard",
  "FusionVault",
  "FusionClankerAdapter",
  "FusionClankerFactory",
  "FusionUsdtRouter",
  "FusionQuickBuyRouter",
]);

async function exportArtifacts() {
  const hre = loadHardhat();
  const root = path.resolve(__dirname, "../../contracts");
  const directory = path.join(root, "dist");
  fs.mkdirSync(directory, { recursive: true });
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
    const target = path.join(directory, `${name}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(artifact, null, 2) + "\n");
    fs.renameSync(temporary, target);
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
  const temporary = path.join(directory, `manifest.${process.pid}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(metadata, null, 2) + "\n");
  fs.renameSync(temporary, path.join(directory, "manifest.json"));
  console.log(
    `Exported ${NAMES.length} production artifacts from the current pinned compiler inputs.`,
  );
  return metadata;
}
if (require.main === module)
  exportArtifacts().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
export { exportArtifacts, NAMES };

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { localEnvironment, settingsFrom } from "../../helpers/frontend-settings.mts";

const bundle = buildSync({
  entryPoints: [
    new URL(
      "../../../frontend/src/fusion/live/server/config.ts",
      import.meta.url,
    ).pathname,
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
});
const module = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/live/server/config.ts"),
};
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url),
  module,
  module.exports,
);
const { readApplicationConfiguration, serverSettings } = module.exports;
const env = { ...localEnvironment };
const config = () => serverSettings(settingsFrom(env));
const loadApplicationDeployment = async () => module.exports.loadApplicationDeployment(config());
const loadApplicationConfiguration = async () => module.exports.loadApplicationConfiguration(config());
const loadDeployment = async () => module.exports.loadDeployment(config());

test("application config dispatches deposit manifests and prevents native launch API use", async () => {
  const previous = process.cwd(),
    directory = await mkdtemp(path.join(tmpdir(), "index-config-"));
  const addr = (n: number) => "0x" + n.toString(16).padStart(40, "0");
  const legacy = {
    schemaVersion: 1,
    venue: "clanker" as const,
    chainId: 31337,
    settlementToken: addr(1),
    maxSupply: "1000000000000000000000000000",
    deploymentBlock: 123,
    native: {},
    contracts: {
      factory: addr(2),
      implementation: addr(3),
      executor: addr(4),
      adapter: addr(5),
      guard: addr(6),
      inventory: addr(7),
    },
  };
  const fixture = {
    schemaVersion: 1,
    issuanceModel: "deposit" as const,
    executionVersion: 2,
    chainId: 31337,
    settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    deploymentBlock: 123,
    contracts: {
      factory: legacy.contracts.factory,
      implementation: legacy.contracts.implementation,
      executor: legacy.contracts.executor,
    },
  };
  try {
    await mkdir(path.join(directory, "config"));
    process.chdir(directory);
    env.FUSION_DEPLOYMENT_FILE=path.join(directory,"config/deployment.json");
    const save = (data: {
      schemaVersion: number;
      issuanceModel?: string;
      executionVersion?: number;
      chainId: number;
      settlementToken: string;
      deploymentBlock: number;
      contracts:
        | {
            factory: string;
            implementation: string;
            executor: string;
            adapter: string;
            guard: string;
            inventory: string;
          }
        | { factory: string; implementation: string; executor: string };
      venue?: string;
      maxSupply?: string;
      native?: {};
    }) =>
      writeFile(
        path.join(directory, "config/deployment.json"),
        JSON.stringify(data),
      );
    await save(fixture);
    const deployment = await loadApplicationDeployment();
    assert("issuanceModel" in deployment);
    assert.equal(deployment.issuanceModel, "deposit");
    const explicit = path.join(directory, "runtime-deployment.json");
    await writeFile(
      explicit,
      JSON.stringify({ ...fixture, deploymentBlock: 456 }),
    );
    const originalSetting = env.FUSION_DEPLOYMENT_FILE;
    env.FUSION_DEPLOYMENT_FILE = explicit;
    assert.equal((await loadApplicationDeployment()).deploymentBlock, 456);
    env.FUSION_DEPLOYMENT_FILE = explicit + ".missing";
    await assert.rejects(
      loadApplicationDeployment(),
      /Configured deployment file is unavailable/,
    );
    await assert.rejects(readApplicationConfiguration("relative.json", undefined), /must be absolute/);
    env.FUSION_DEPLOYMENT_FILE = originalSetting;
    await assert.rejects(loadDeployment(), /Native launch endpoints/);
    await save({ ...fixture, issuanceModel: "unknown" });
    await assert.rejects(
      loadApplicationDeployment(),
      /Unsupported issuance model/,
    );
    await save({ ...fixture, executionVersion: 999 });
    await assert.rejects(
      loadApplicationDeployment(),
      /Unsupported index deployment/,
    );
    await save(legacy);
    assert.equal(
      (await loadApplicationDeployment()).contracts.factory,
      (await loadDeployment()).contracts.factory,
    );
    await save({ ...legacy, settlementToken: fixture.settlementToken });
    const additive = {
      ...fixture,
      contracts: { ...fixture.contracts, factory: addr(20) },
    };
    env.FUSION_INDEX_DEPLOYMENT_FILE=path.join(directory,"config/index-deployment.json");
    await writeFile(
      path.join(directory, "config/index-deployment.json"),
      JSON.stringify(additive),
    );
    const combined = await loadApplicationConfiguration();
    assert(
      "deployments" in combined &&
        combined.indexDeployment &&
        combined.deployments.clanker,
    );
    assert.equal(
      combined.indexDeployment.contracts.factory,
      additive.contracts.factory,
    );
    assert.equal(
      combined.deployments.clanker.contracts.factory,
      legacy.contracts.factory,
    );
    await writeFile(
      path.join(directory, "config/index-deployment.json"),
      JSON.stringify({ ...additive, chainId: 8453 }),
    );
    await assert.rejects(
      loadApplicationConfiguration(),
      /share a chain/,
    );
  } finally {
    process.chdir(previous);
    await rm(directory, { recursive: true, force: true });
  }
});

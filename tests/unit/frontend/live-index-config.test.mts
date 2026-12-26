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
async function load() {
  const settings = serverSettings(settingsFrom(env));
  assert(settings.kind === "ok");
  return module.exports.loadApplicationConfiguration(settings.value);
}
async function deployed() {
  const loaded = await load();
  assert(loaded.kind === "ok");
  return loaded.value;
}
/** The code of a refused deployment, with its text or the text of its cause. */
function refusal(loaded: Awaited<ReturnType<typeof readApplicationConfiguration>>) {
  assert(loaded.kind === "error");
  const { error } = loaded;
  return [error.code, "message" in error ? error.message : String(error.cause)];
}

test("the application reads deposit manifests from its explicit files and refuses native ones", async () => {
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
    const deployment = await deployed();
    assert("issuanceModel" in deployment);
    assert.equal(deployment.issuanceModel, "deposit");
    const explicit = path.join(directory, "runtime-deployment.json");
    await writeFile(
      explicit,
      JSON.stringify({ ...fixture, deploymentBlock: 456 }),
    );
    const originalSetting = env.FUSION_DEPLOYMENT_FILE;
    env.FUSION_DEPLOYMENT_FILE = explicit;
    assert.equal((await deployed()).deploymentBlock, 456);
    env.FUSION_DEPLOYMENT_FILE = explicit + ".missing";
    assert.deepEqual(refusal(await load()),
      ["DEPLOYMENT_UNAVAILABLE", "Configured deployment file is unavailable."]);
    assert.deepEqual(refusal(await readApplicationConfiguration("relative.json", undefined)),
      ["DEPLOYMENT_INVALID", "Deployment file paths must be absolute."]);
    env.FUSION_DEPLOYMENT_FILE = originalSetting;
    await save({ ...fixture, issuanceModel: "unknown" });
    assert.deepEqual(refusal(await load()), ["DEPLOYMENT_UNSUPPORTED", "Unsupported issuance model."]);
    await save({ ...fixture, executionVersion: 999 });
    assert.deepEqual(refusal(await load()), ["DEPLOYMENT_INVALID", "Error: Unsupported index deployment."]);
    await save(legacy);
    assert.deepEqual(refusal(await load()),
      ["DEPLOYMENT_UNSUPPORTED", "Native deployments are no longer supported. Configure an index deployment."]);
  } finally {
    process.chdir(previous);
    await rm(directory, { recursive: true, force: true });
  }
});

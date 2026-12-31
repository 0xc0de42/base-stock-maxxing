import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { getAddress, ZeroAddress, ZeroHash } from "ethers";
import { ok } from "@fusion/catalog-contracts";
import { decodeDepositDeployment, loadDepositDeployment, loadReadDeployments } from "../../../backend/src/assets/deployment.ts";
import { parseIndexDeployment } from "../../../packages/fusion-read/src/indexDeployment.ts";
import { basePin } from "../../helpers/backend-settings.mts";
import { readApplicationConfiguration } from "../../../frontend/src/fusion/live/server/config.ts";

const address = (digit: string) => "0x" + digit.repeat(40);
const settlementToken = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const clanker = {
  schemaVersion: 1, venue: "clanker", chainId: 31337, settlementToken, deploymentBlock: 12, maxSupply: "100",
  contracts: { factory: address("1"), implementation: address("2"), executor: address("3"),
    adapter: address("4"), guard: address("5"), inventory: address("6") },
  native: { poolManager: address("7") },
};
const index = {
  schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, settlementToken, deploymentBlock: 34,
  contracts: { factory: address("a"), implementation: address("b"), executor: address("c") },
};
const vault = { ...index, issuanceModel: "clanker-vault", executionVersion: 5,
  contracts: { ...index.contracts, factory: address("5") } };
const primary = { ...vault, routePolicyVersion: 1, preview: address("7"),
  contracts: { ...vault.contracts, factory: address("6") },
  deploymentBlock: basePin.blockNumber + 1 };
function save(file:string,data:unknown) {
  if(path.basename(file)==="index-deployment.json") process.env.FUSION_INDEX_DEPLOYMENT_FILE=file;
  return writeFile(file,JSON.stringify(data));
}

async function files(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "fusion-selection-"));
  const config = path.join(root, "frontend", "config");
  const main = path.join(config, "deployment.json");
  const previous = process.env.FUSION_DEPLOYMENT_FILE;
  const companion=process.env.FUSION_INDEX_DEPLOYMENT_FILE;
  t.after(()=>{if(companion===undefined) delete process.env.FUSION_INDEX_DEPLOYMENT_FILE; else process.env.FUSION_INDEX_DEPLOYMENT_FILE=companion;});
  const cwd = process.cwd();
  t.after(async () => {
    process.chdir(cwd);
    if (previous === undefined) delete process.env.FUSION_DEPLOYMENT_FILE;
    else process.env.FUSION_DEPLOYMENT_FILE = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(config, { recursive: true });
  process.env.FUSION_DEPLOYMENT_FILE = main;
  return { root, main, sibling: path.join(config, "index-deployment.json"), fallback: path.join(config, "deployments.json") };
}

/** Next's reading of the files that a test names in the environment. */
const readByNext = () =>
  readApplicationConfiguration(process.env.FUSION_DEPLOYMENT_FILE, process.env.FUSION_INDEX_DEPLOYMENT_FILE);
async function loadApplicationConfiguration() {
  const loaded = await readByNext();
  assert(loaded.kind === "ok");
  return loaded.value;
}
/** Next refuses the files with this code, and its text or that of its cause matches. */
async function nextRefuses(code: string, message: RegExp) {
  const loaded = await readByNext();
  assert(loaded.kind === "error");
  assert.equal(loaded.error.code, code);
  assert.match("message" in loaded.error ? loaded.error.message : String(loaded.error.cause), message);
}

/** The catalog's settings for the same files. */
const catalogFiles = () => ({
  FUSION_DEPLOYMENT_FILE: process.env.FUSION_DEPLOYMENT_FILE ?? "",
  FUSION_INDEX_DEPLOYMENT_FILE: process.env.FUSION_INDEX_DEPLOYMENT_FILE,
});

/** Next no longer serves a native deployment, while the catalog still reads one. */
const refusesNative = () => nextRefuses("DEPLOYMENT_UNSUPPORTED", /Native deployments are no longer supported/);

async function rejected(code: string, message: RegExp, nextCode = code) {
  const expected = { kind: "error", error: { code } };
  await Promise.all([
    nextRefuses(nextCode, message),
    loadReadDeployments(catalogFiles(), basePin).then(value => assert.deepEqual(value, expected)),
    loadDepositDeployment(catalogFiles(), basePin).then(value => assert.deepEqual(value, expected)),
  ]);
}

test("Next and catalog reject different embedded and sibling indexes, including same-factory wiring changes", async t => {
  const { main, sibling } = await files(t);
  await save(main, { ...clanker, indexDeployment: index });
  for (const patch of [
    { contracts: { ...index.contracts, factory: address("d") } },
    { contracts: { ...index.contracts, executor: address("e") } },
    { contracts: { ...index.contracts, implementation: address("f") } },
    { deploymentBlock: 35 },
    { chainId: 8453 },
    { assets: [{ address: address("8") }] },
  ]) {
    await save(sibling, { ...index, ...patch });
    await rejected("DEPLOYMENT_CONFLICT", /indexDeployment conflicts with index-deployment.json/);
  }
});

test("the catalog accepts the embedded index, an equivalent sibling and a sibling alone, and Next refuses the native file", async t => {
  const { main, sibling } = await files(t);
  await save(main, { ...clanker, indexDeployment: index });
  const check = async () => {
    const [, catalog] = await Promise.all([refusesNative(), loadReadDeployments(catalogFiles(), basePin)]);
    assert.equal(catalog.kind, "ok");
    assert.deepEqual(catalog.value.map(item => item.manifest.contracts.factory.toLowerCase()),
      [clanker.contracts.factory, index.contracts.factory]);
  };
  await check();
  await save(sibling, { ...index, settlementToken: settlementToken.toLowerCase(), contracts: {
    executor: getAddress(index.contracts.executor), factory: getAddress(index.contracts.factory),
    implementation: getAddress(index.contracts.implementation),
  } });
  await check();
  await save(main, clanker);
  await check();
});

test("malformed duplicates and duplicate factory scopes cannot be hidden by another valid file", async t => {
  const { main, sibling } = await files(t);
  await save(main, { ...clanker, indexDeployment: index });
  process.env.FUSION_INDEX_DEPLOYMENT_FILE=sibling;
  await writeFile(sibling, "malformed");
  await rejected("DEPLOYMENT_INVALID", /index-deployment.json/);
  await save(sibling, { ...index, executionVersion: 1 });
  await rejected("DEPLOYMENT_INVALID", /Invalid index/);
  await save(main, { ...clanker, indexDeployment: { ...index, contracts: {} } });
  await save(sibling, index);
  await rejected("DEPLOYMENT_INVALID", /Invalid index/);
  await save(main, clanker);
  await save(sibling, { ...index, contracts: clanker.contracts });
  await rejected("DEPLOYMENT_INVALID", /no longer supported/, "DEPLOYMENT_UNSUPPORTED");
});

test("standalone index selection ignores unrelated siblings and missing explicit files never fall back", async t => {
  const { main, sibling, fallback } = await files(t);
  await Promise.all([save(main, index), save(sibling, { ...index, deploymentBlock: 35 }), save(fallback, clanker)]);
  const [app, catalog] = await Promise.all([loadApplicationConfiguration(), loadReadDeployments(catalogFiles(), basePin)]);
  assert("issuanceModel" in app);
  assert.equal(app.deploymentBlock, index.deploymentBlock);
  assert.equal(catalog.kind, "ok");
  assert.deepEqual(catalog.value, [{ kind: "deposit", manifest: index }]);
  process.env.FUSION_DEPLOYMENT_FILE = main + ".missing";
  await rejected("DEPLOYMENT_UNAVAILABLE", /Configured deployment file is unavailable/);
  process.env.FUSION_DEPLOYMENT_FILE = "relative.json";
  await rejected("DEPLOYMENT_INVALID", /must be absolute/);
});

test("the catalog reads the deployment that its settings name, whatever the environment says", async t => {
  const { main, fallback } = await files(t);
  await Promise.all([save(main, clanker), save(fallback, index)]);
  assert.equal(process.env.FUSION_DEPLOYMENT_FILE, main);
  const config = { FUSION_DEPLOYMENT_FILE: fallback };
  assert.deepEqual(await loadReadDeployments(config, basePin), ok([{ kind: "deposit", manifest: index }]));
  assert.deepEqual(await loadDepositDeployment(config, basePin), ok(index));
});

test("both servers require explicit paths to load deployments.json, and the catalog keeps the native factories", async t => {
  const { root, fallback, sibling } = await files(t);
  await save(fallback, { schemaVersion: 2, defaultVenue: "clanker", deployments: { clanker } });
  await save(sibling, index);
  delete process.env.FUSION_DEPLOYMENT_FILE;
  await rejected("DEPLOYMENT_INVALID", /must be absolute/);
  process.env.FUSION_DEPLOYMENT_FILE=fallback;
  process.chdir(root);
  const catalog = await loadReadDeployments(catalogFiles(), basePin);
  process.chdir(path.join(root, "frontend"));
  await refusesNative();
  assert.equal(catalog.kind, "ok");
  assert.deepEqual(catalog.value.map(item => item.manifest.contracts.factory),
    [clanker.contracts.factory, index.contracts.factory]);
});

test(`V5 configuration and catalog retain the fork identity and resolve each earlier factory separately`, async t => {
  const { main, sibling } = await files(t);
  const version = primary.executionVersion;
  const combined = { ...primary, previousVaultDeployment: vault, previousIndexDeployment: index };
  const instance = "0x" + "12".repeat(32);
  const fork = basePin;
  await save(main, { ...combined, instance, fork, receipts: [{ ignored: true }] });
  await save(sibling, vault);
  const app = await loadApplicationConfiguration();
  assert("issuanceModel" in app);
  assert(app.executionVersion !== 2 && app.executionVersion === version);
  assert.equal(app.preview, primary.preview);
  assert.equal("instance" in app || "receipts" in app, false);
  assert.deepEqual(app.previousVaultDeployments?.map(entry => entry.executionVersion), [5]);
  const active = await loadDepositDeployment(catalogFiles(), basePin);
  assert.equal(active.kind, "ok");
  assert.deepEqual(active.value, { ...app, instance });
  const catalog = await loadReadDeployments(catalogFiles(), basePin);
  assert.equal(catalog.kind, "ok");
  assert.deepEqual(catalog.value.map(entry => entry.manifest.executionVersion), [version, 5, 2]);

  await save(main, { ...clanker, indexDeployment: combined });
  await rejected("DEPLOYMENT_CONFLICT", /conflicts/);
  await save(sibling, combined);
  const bundle = await loadReadDeployments(catalogFiles(), basePin);
  assert.equal(bundle.kind, "ok");
  assert.deepEqual(bundle.value.map(entry => entry.manifest.executionVersion), [undefined, version, 5, 2]);
  for (const patch of [{ instance: ZeroHash }, { instance: "0x12" }, { fork: { ...fork, blockHash: instance } },
    { fork: { ...fork, blockNumber: fork.blockNumber + 1 } }, { fork: {} }])
    assert.equal(decodeDepositDeployment({ ...primary, ...patch }, basePin).kind, "error");
});

test("incomplete, downgraded and nonlocal indexed manifests never select the V5 fallback", async t => {
  const { main, sibling, fallback } = await files(t);
  await Promise.all([save(fallback, vault), save(sibling, vault)]);
  for (const patch of [
    { executionVersion: 4 }, { executionVersion: 7 }, { issuanceModel: "deposit" }, { chainId: 8453 },
    { preview: undefined }, { preview: ZeroAddress }, { routePolicyVersion: undefined }, { routePolicyVersion: 3 },
    { routeConfigHash: "0x1234" }, { routeConfigHash: ZeroHash },
    { previousVaultDeployments: [vault, vault] }, { previousVaultDeployment: { ...vault, contracts: primary.contracts } },
    { previousIndexDeployment: { ...index, chainId: 8453 } }, { previousVaultDeployment: { ...vault, previousIndexDeployment: index } },
  ]) {
    const bad = { ...primary, ...patch };
    assert.throws(() => parseIndexDeployment(bad));
    await save(main, bad);
    await rejected("DEPLOYMENT_INVALID", /./);
  }
});

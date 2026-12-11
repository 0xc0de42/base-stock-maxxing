import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { getAddress } from "ethers";
import { loadDepositDeployment, loadReadDeployments } from "../../../backend/src/assets/deployment.ts";
import { loadApplicationConfiguration } from "../../../frontend/src/fusion/live/server/config.ts";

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
const save = (file: string, data: unknown) => writeFile(file, JSON.stringify(data));

async function files(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "fusion-selection-"));
  const config = path.join(root, "frontend", "config");
  const main = path.join(config, "deployment.json");
  const previous = process.env.FUSION_DEPLOYMENT_FILE;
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

async function rejected(code: string, message: RegExp) {
  const expected = { kind: "error", error: { code } };
  await Promise.all([
    assert.rejects(loadApplicationConfiguration(), message),
    loadReadDeployments().then(value => assert.deepEqual(value, expected)),
    loadDepositDeployment().then(value => assert.deepEqual(value, expected)),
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

test("Next and catalog accept the embedded index, an equivalent sibling and a sibling alone", async t => {
  const { main, sibling } = await files(t);
  await save(main, { ...clanker, indexDeployment: index });
  const check = async () => {
    const [app, catalog] = await Promise.all([loadApplicationConfiguration(), loadReadDeployments()]);
    assert("deployments" in app);
    assert.equal(app.indexDeployment?.contracts.factory.toLowerCase(), index.contracts.factory);
    assert.equal(app.deployments.clanker?.contracts.factory, clanker.contracts.factory);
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
  await writeFile(sibling, "malformed");
  await rejected("DEPLOYMENT_INVALID", /index-deployment.json/);
  await save(sibling, { ...index, executionVersion: 1 });
  await rejected("DEPLOYMENT_INVALID", /Invalid index/);
  await save(main, { ...clanker, indexDeployment: { ...index, contracts: {} } });
  await save(sibling, index);
  await rejected("DEPLOYMENT_INVALID", /Invalid index/);
  await save(main, clanker);
  await save(sibling, { ...index, contracts: clanker.contracts });
  await rejected("DEPLOYMENT_INVALID", /distinct factories/);
});

test("standalone index selection ignores unrelated siblings and missing explicit files never fall back", async t => {
  const { main, sibling, fallback } = await files(t);
  await Promise.all([save(main, index), save(sibling, { ...index, deploymentBlock: 35 }), save(fallback, clanker)]);
  const [app, catalog] = await Promise.all([loadApplicationConfiguration(), loadReadDeployments()]);
  assert("issuanceModel" in app);
  assert.equal(app.deploymentBlock, index.deploymentBlock);
  assert.equal(catalog.kind, "ok");
  assert.deepEqual(catalog.value, [{ kind: "deposit", manifest: index }]);
  process.env.FUSION_DEPLOYMENT_FILE = main + ".missing";
  await rejected("DEPLOYMENT_UNAVAILABLE", /Configured deployment file is unavailable/);
  process.env.FUSION_DEPLOYMENT_FILE = "relative.json";
  await rejected("DEPLOYMENT_INVALID", /must be absolute/);
});

test("both default paths load deployments.json and preserve the explicit default venue and native factories", async t => {
  const { root, fallback, sibling } = await files(t);
  const bankr = { ...clanker, venue: "bankr", launchpadId: "1", contracts: { ...clanker.contracts, factory: address("8") } };
  await save(fallback, { schemaVersion: 2, defaultVenue: "bankr", deployments: { clanker, bankr } });
  await save(sibling, index);
  delete process.env.FUSION_DEPLOYMENT_FILE;
  process.chdir(root);
  const catalog = await loadReadDeployments();
  process.chdir(path.join(root, "frontend"));
  const app = await loadApplicationConfiguration();
  assert("deployments" in app);
  assert.equal(app.defaultVenue, "bankr");
  assert.equal(app.deployments[app.defaultVenue]?.contracts.factory, bankr.contracts.factory);
  assert.equal(app.indexDeployment?.contracts.factory.toLowerCase(), index.contracts.factory);
  assert.equal(catalog.kind, "ok");
  assert.deepEqual(catalog.value.map(item => item.manifest.contracts.factory),
    [bankr.contracts.factory, clanker.contracts.factory, index.contracts.factory]);
});

import { isStrategyEndpoint } from "../../../backend/src/assets/indexedFork.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { getAddress, toBeHex, ZeroAddress, ZeroHash } from "ethers";
import { err, none, ok } from "@fusion/catalog-contracts";
import { decodeDepositDeployment, loadDepositDeployment, loadReadDeployments } from "../../../backend/src/assets/deployment.ts";
import { createConfiguredCollection } from "../../../backend/src/assets/configured.ts";
import { localRouteService } from "../../../backend/src/catalog/trading-routes/service.ts";
import { verifyRuntime } from "../../../backend/src/startup.ts";
import { BASE_CLANKER_DEPLOYMENTS } from "../../../packages/catalog-domain/src/clanker-deployments.ts";
import { parseIndexDeployment } from "../../../packages/fusion-read/src/indexDeployment.ts";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";
import { recordedLog, silentLogger } from "../../helpers/log.mts";
import { serveFork } from "./fixtures/fork.mts";
import { vaultFixture } from "./fixtures/vault.mts";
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
const strategy = { ...vault, executionVersion: 6, routePolicyVersion: 1, preview: address("7"),
  contracts: { ...vault.contracts, factory: address("6") }, routeConfigHash: "0x" + "ab".repeat(32),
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
const catalogFiles = () => backendSettings({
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
  const config = backendSettings({ FUSION_DEPLOYMENT_FILE: fallback });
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

const { routeConfigHash: _hash, ...policy } = strategy;
const indexed = { ...policy, executionVersion: 5 };
for (const primary of [indexed, strategy])
test(`V${primary.executionVersion} configuration and catalog retain the fork identity and resolve each earlier factory separately`, async t => {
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
  if (app.executionVersion === 6) assert.equal(app.routeConfigHash, strategy.routeConfigHash);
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

for (const version of [5, 6] as const)
test(`V${version} catalog publishes no factory, active or earlier, until the fork and the active deployment match the file`, async t => {
  const { main } = await files(t);
  const { provider, manifest, state, oldFactory } = vaultFixture(version);
  // Version 5 needs no preset setting: any loopback fork at the pin may carry it.
  const preset = version === 6 ? { DEMO_INDEXED_PRESET: "1", FUSION_BASE_FORK_FILE: "/demo/fork.json" } as const : {};
  const config = backendSettings({ FUSION_DEPLOYMENT_FILE: main, RPC_URL: await serveFork(t, provider), ...preset });
  await save(main, { ...manifest, instance: state.instance, fork: basePin });
  const valid = { ...state };
  for (const factory of [manifest.contracts.factory.toLowerCase(), oldFactory]) {
    // A new collection each time, because a verified fork keeps its lease for a while.
    const read = () => createConfiguredCollection(config, basePin, silentLogger)(
      { scope: { chainId: 8453, deploymentId: factory }, sources: ["fusion"] });
    for (const patch of [{ instance: toBeHex(601, 32) }, { launchCap: 0n }, { code: "0x" }, { allowance: 0n }]) {
      Object.assign(state, valid, patch);
      const refused = await read();
      assert(refused.kind === "error", Object.keys(patch)[0]);
      assert.equal(refused.error.code, "ASSETS_UNAVAILABLE");
    }
    Object.assign(state, valid);
    const published = await read();
    assert(published.kind === "ok");
    assert(published.value.rows.length > 0);
  }
});

test("a pin file that changes after start fails the health check, because the readers keep the pin from startup", async t => {
  const { root, main } = await files(t);
  const file = path.join(root, "pin.json");
  const moved = { ...basePin, blockHash: "0x" + "34".repeat(32) };
  const manifest = { ...strategy, fork: moved };
  await Promise.all([save(file, moved), save(main, manifest)]);
  assert.equal(decodeDepositDeployment(manifest, moved).kind, "ok");
  assert.deepEqual(decodeDepositDeployment(manifest, basePin), err({ code: "DEPLOYMENT_INVALID" }));
  const config = backendSettings({ RPC_URL: "http://127.0.0.1:1", FUSION_DEPLOYMENT_FILE: main, FUSION_BASE_FORK_FILE: file,
    FUSION_HISTORY_FILE: path.join(root, "history.sqlite"), FUSION_IDENTITY_DIRECTORY: root });
  assert.deepEqual(await verifyRuntime(config, basePin), err("DEPLOYMENT_INVALID"));
  // A new process takes the pin from the file, so only the unreachable fork stops it.
  assert.deepEqual(await verifyRuntime(config), err("RPC_UNREACHABLE"));
});

test("a missing pin file has its own code, and a pin path that is a directory returns the unexpected error with its cause", async t => {
  const { root } = await files(t);
  assert.deepEqual(await verifyRuntime(backendSettings({ FUSION_BASE_FORK_FILE: path.join(root, "missing.json") })),
    err("CONFIGURATION_PATH_UNAVAILABLE"));
  const checked = await verifyRuntime(backendSettings({ FUSION_BASE_FORK_FILE: root }));
  assert(checked.kind === "error" && typeof checked.error === "object");
  const { code, cause } = checked.error;
  assert(cause instanceof Error && "code" in cause);
  assert.deepEqual([code, cause.code], ["UNEXPECTED", "EISDIR"]);
});

test("incomplete, downgraded and nonlocal V6 manifests never select the V5 fallback", async t => {
  const { main, sibling, fallback } = await files(t);
  const indexed = backendSettings({ DEMO_INDEXED_PRESET: "1", FUSION_BASE_FORK_FILE: "/demo/fork.json" });
  assert.equal(isStrategyEndpoint("http://127.0.0.1:8545", indexed), true);
  assert.equal(isStrategyEndpoint("https://mainnet.base.org", indexed), false);
  assert.equal(isStrategyEndpoint("http://127.0.0.1:8545", backendSettings()), false);
  await Promise.all([save(fallback, vault), save(sibling, vault)]);
  for (const patch of [
    { executionVersion: 5 }, { executionVersion: 7 }, { issuanceModel: "deposit" }, { chainId: 8453 },
    { preview: undefined }, { preview: ZeroAddress }, { routePolicyVersion: undefined }, { routePolicyVersion: 2 },
    { routeConfigHash: undefined }, { routeConfigHash: "0x1234" }, { routeConfigHash: ZeroHash },
    { previousVaultDeployments: [vault, vault] }, { previousVaultDeployment: { ...vault, contracts: strategy.contracts } },
    { previousIndexDeployment: { ...index, chainId: 8453 } }, { previousVaultDeployment: { ...vault, previousIndexDeployment: index } },
  ]) {
    const bad = { ...strategy, ...patch };
    assert.throws(() => parseIndexDeployment(bad));
    await save(main, bad);
    await rejected("DEPLOYMENT_INVALID", /./);
  }
  await save(main, { ...strategy, previousVaultDeployment: vault });
  for (const [endpoint, code] of [
    ["", "ROUTE_RPC_NOT_LOCAL"], ["http://127.0.0.1:8545", "ROUTE_RPC_NOT_STRATEGY"],
    ["http://127.0.0.1:18545", "ROUTE_RPC_NOT_STRATEGY"], ["https://example.invalid", "ROUTE_RPC_NOT_LOCAL"],
  ]) {
    const config = backendSettings({ FUSION_DEPLOYMENT_FILE: main, RPC_URL: endpoint, FUSION_LOCAL_ROUTE_REGISTRATION: "1" });
    const read = createConfiguredCollection(config, basePin, silentLogger);
    for (const { contracts } of [strategy, vault]) {
      assert.deepEqual(await read({ scope: { chainId: 8453, deploymentId: contracts.factory }, sources: ["fusion"] }), {
        kind: "error", error: { code: "UNSUPPORTED_DEPLOYMENT" },
      });
    }
    assert.deepEqual(await localRouteService(config, basePin, silentLogger, {
      lookup: async () => assert.fail("no route lookup"), openProvider: () => assert.fail("no RPC client"),
    }), err(code));
  }
});

test("route registration refuses a deployment or fork it can't verify with a code, and closes its RPC client", async t => {
  const { main } = await files(t);
  const { provider, manifest, state } = vaultFixture();
  const destroy = t.mock.method(provider, "destroy");
  const config = backendSettings({ FUSION_DEPLOYMENT_FILE: main, RPC_URL: "http://127.0.0.1:18546", FUSION_LOCAL_ROUTE_REGISTRATION: "1" });
  const start = (settings = config) => localRouteService(settings, basePin, silentLogger, {
    lookup: async () => assert.fail("no route lookup"), openProvider: () => provider,
  });
  assert.deepEqual(await start({ ...config, FUSION_LOCAL_ROUTE_REGISTRATION: "0" }), ok(none()));
  assert.deepEqual(await start(), err("DEPLOYMENT_UNAVAILABLE"));
  await save(main, vault);
  assert.deepEqual(await start(), err("ROUTE_DEPLOYMENT_UNSUPPORTED"));
  assert.equal(destroy.mock.callCount(), 0);

  await save(main, { ...manifest, instance: state.instance });
  state.pin = toBeHex(12, 32);
  assert.deepEqual(await start(), err("ROUTE_FORK_MISMATCH"));
  state.pin = basePin.blockHash;
  const send = t.mock.method(provider, "send", async () => ({ forkConfig: {} }));
  assert.deepEqual(await start(), err("ROUTE_FORK_MISMATCH"));
  send.mock.restore();
  const getBlock = provider.getBlock.bind(provider);
  const missing = t.mock.method(provider, "getBlock", async (tag: string | number) => tag === manifest.deploymentBlock ? null : getBlock(tag));
  assert.deepEqual(await start(), err("ROUTE_DEPLOYMENT_BLOCK_MISSING"));
  missing.mock.restore();
  state.factoryVersion = 5n;
  assert.deepEqual(await start(), err("ROUTE_DEPLOYMENT_UNVERIFIED"));
  assert.equal(destroy.mock.callCount(), 4);
});

test("route registration starts for a plain vault only while its launch cap, preview and funding match", async t => {
  const { main } = await files(t);
  const { provider, manifest, state } = vaultFixture(5);
  await save(main, manifest);
  const config = backendSettings({ FUSION_DEPLOYMENT_FILE: main, RPC_URL: "http://127.0.0.1:18546", FUSION_LOCAL_ROUTE_REGISTRATION: "1" });
  const start = () => localRouteService(config, basePin, silentLogger, {
    lookup: async () => assert.fail("no route lookup"), openProvider: () => provider,
  });
  const valid = { ...state };
  for (const patch of [{ launchCap: 5_000_001n }, { code: "0x" }, { allowance: 0n }, { balance: 9_999_999n }]) {
    Object.assign(state, valid, patch);
    assert.deepEqual(await start(), err("ROUTE_DEPLOYMENT_UNVERIFIED"));
  }
  Object.assign(state, valid);
  const started = await start();
  assert(started.kind === "ok" && started.value.kind === "some");
  await started.value.value.stop();
});

test("a failed read of registered routes or of a block is a retry, and its cause is logged", async t => {
  const { main } = await files(t);
  const { provider, manifest, state, clanker } = vaultFixture();
  await save(main, { ...manifest, instance: state.instance });
  const { logger, lines } = recordedLog();
  const config = backendSettings({ FUSION_DEPLOYMENT_FILE: main, RPC_URL: "http://127.0.0.1:18546", FUSION_LOCAL_ROUTE_REGISTRATION: "1" });
  const started = await localRouteService(config, basePin, logger, { lookup: async () => ok(none()), openProvider: () => provider });
  assert(started.kind === "ok" && started.value.kind === "some");
  const { reads, stop } = started.value.value;
  t.after(() => stop());
  const block = await reads.head();
  assert(block.kind === "ok");
  const down = new Error("connection refused");
  const fail = async () => { throw down; };
  t.mock.method(provider, "getLogs", fail);
  t.mock.method(provider, "getBlock", fail);
  const retry = err({ status: "retry", reason: "RPC_FAILURE" });
  assert.deepEqual(await reads.registered([clanker], block.value), retry);
  assert.deepEqual(await reads.onChain(block.value), retry);
  const error = { name: "Error", message: "connection refused", stack: down.stack };
  assert.deepEqual(lines, ["registered", "onChain"].map(read => ({ level: "warn", event: "catalog.route.read.failed", read, error })));
});

test("a route check that can't read the chain is a retry without the cause, which is logged", async t => {
  const { main } = await files(t);
  const { provider, manifest, state, clanker } = vaultFixture();
  await save(main, { ...manifest, instance: state.instance });
  const { logger, lines } = recordedLog();
  const config = backendSettings({ FUSION_DEPLOYMENT_FILE: main, RPC_URL: "http://127.0.0.1:18546", FUSION_LOCAL_ROUTE_REGISTRATION: "1" });
  const started = await localRouteService(config, basePin, logger, { lookup: async () => ok(none()), openProvider: () => provider });
  assert(started.kind === "ok" && started.value.kind === "some");
  const { reads, stop } = started.value.value;
  t.after(() => stop());
  const block = await reads.head();
  assert(block.kind === "ok");
  const deployment = BASE_CLANKER_DEPLOYMENTS.find(({ version }) => version === "v5");
  assert(deployment);
  const launch = {
    chainId: 8453, token: clanker, factory: deployment.factory, version: deployment.version, blockNumber: basePin.blockNumber,
    blockHash: basePin.blockHash, transactionHash: toBeHex(1, 32), transactionIndex: 0, logIndex: 0,
    name: none(), symbol: none(), positionId: none(), pairType: none(),
  } as const;
  const down = new Error("connection refused");
  t.mock.method(provider, "getCode", async () => { throw down; });
  assert.deepEqual(await reads.probe(launch, block.value), err({ status: "retry", reason: "RPC_FAILURE" }));
  const error = { name: "Error", message: "connection refused", stack: down.stack };
  assert.deepEqual(lines, [{ level: "warn", event: "catalog.route.read.failed", read: "probe", error }]);
});

for (const version of [5, 6] as const)
test(`V${version} route admission checks the selected factory, instance and head before serving a cached result`, async t => {
  const { main } = await files(t);
  const { provider, manifest, state, clanker, oldFactory } = vaultFixture(version);
  await save(main, { ...manifest, instance: state.instance });
  const config = backendSettings({ FUSION_DEPLOYMENT_FILE: main, RPC_URL: "http://127.0.0.1:18546", FUSION_LOCAL_ROUTE_REGISTRATION: "1" });
  let lookups = 0;
  const started = await localRouteService(config, basePin, silentLogger, {
    lookup: async () => { lookups++; return ok(none()); }, openProvider: () => provider,
  });
  assert(started.kind === "ok" && started.value.kind === "some");
  const service = started.value.value;
  t.after(() => service.stop());
  const { factory, executor } = manifest.contracts;
  const request = { chainId: manifest.chainId, factory, executor, token: clanker };
  const wrong = { status: "unavailable", reason: "WRONG_DEPLOYMENT" };
  assert.deepEqual(await service.check({ ...request, factory: oldFactory }), wrong);
  state.clankerKind = 0n;
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await service.check(request), { status: "unavailable", reason: "NO_LAUNCH" });
  }
  assert.equal(lookups, 1);
  state.clankerKind = 2n;
  state.headHash = toBeHex(12, 32);
  assert.deepEqual(await service.check(request), { status: "unavailable", reason: "NO_LAUNCH" });
  state.factoryVersion = 0n;
  assert.deepEqual(await service.check(request), wrong);
  state.factoryVersion = BigInt(version);
  state.instance = state.headHash;
  assert.deepEqual(await service.check(request), wrong);
});

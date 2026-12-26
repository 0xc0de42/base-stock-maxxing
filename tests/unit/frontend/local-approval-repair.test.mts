import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AbiCoder, id, Interface, keccak256, toQuantity } from "ethers";
import { STRATEGY_FACTORY_ABI, STRATEGY_ROUTES } from "../../../packages/fusion-read/src/indexAbi.ts";
import fork from "../../../contracts/config/base-fork.json" with { type: "json" };
import { repair, repairCli } from "../../../scripts/demo/approval-repair.cts";
import { stageApproval } from "../../../backend/src/gateway/approval.ts";
import { parseBasePin } from "../../../packages/fusion-read/src/baseFork.ts";
import { publicRuntime } from "../../../packages/fusion-read/src/publicRuntime.ts";
import { loadFrontendEnv } from "../../../frontend/src/config/env.ts";
import { createApprovalRemoval } from "../../../frontend/src/fusion/live/server/approvalRemoval.ts";
import { localEnvironment, settingsFrom, splitEnvironment, stageEnvironment } from "../../helpers/frontend-settings.mts";

/** The route with the settings a test puts in the environment, completed from `.env.example`. */
const GET = createApprovalRemoval(() => {
  const { DEMO_STATE_DIR, FUSION_DEPLOYMENT_FILE, FUSION_BASE_FORK_FILE, RPC_URL } = process.env;
  return loadFrontendEnv({ ...localEnvironment, DEMO_STATE_DIR, FUSION_DEPLOYMENT_FILE, FUSION_BASE_FORK_FILE, RPC_URL });
});

const sender = "0x" + "1".repeat(40);
const factory = "0x" + "2".repeat(40);
const hash = id("approval");
const rpc = "http://127.0.0.1:12345";
const browserRpc = "http://127.0.0.1:18546";
const args = ["--drop", hash, sender, "24"];
const deploymentBlock = fork.blockNumber + 1;
const head = { number: toQuantity(deploymentBlock + 1), hash: id("head") };
const advancedHead = { number: toQuantity(deploymentBlock + 2), hash: id("next") };
const manifest = { schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5,
  deploymentBlock, settlementToken: fork.settlementToken, contracts: { factory, implementation: sender, executor: sender } };
const input = new Interface(["function approve(address,uint256)"]).encodeFunctionData("approve", [factory, 5_000_000n]);
const tx = { hash, from: sender, nonce: "0x18", value: "0x0", chainId: "0x7a69", to: fork.settlementToken,
  input, blockNumber: null, blockHash: null };
const strategy = new Interface(STRATEGY_FACTORY_ABI);
const routes = [sender, factory, sender, Array(3).fill("0x" + "00".repeat(20)), [10, 0, 0], [100, 0, 0], [0, 0]];
const pinned = { chainId: 8453, blockNumber: fork.blockNumber, blockHash: fork.blockHash };
const indexed = { ...manifest, routePolicyVersion: 1, preview: sender };
const deployments = {
  5: indexed,
  6: { ...indexed, executionVersion: 6,
    routeConfigHash: keccak256(AbiCoder.defaultAbiCoder().encode(["address", STRATEGY_ROUTES], [fork.settlementToken, routes])) },
};

function request(host = "localhost:3000", site = "same-origin", query: string = hash) {
  return new Request("http://" + host + "/api/local-approval-repair?hash=" + query, {
    headers: { host, "sec-fetch-site": site },
  });
}

async function fixture(t: TestContext, endpoint = rpc) {
  const root = await mkdtemp(join(tmpdir(), "approval-"));
  const directory = endpoint === browserRpc ? join(root, "test-results/v6-browser") : root;
  if (directory !== root) await mkdir(directory, { recursive: true });
  const deployment = join(directory, "indexed.json");
  const file = join(directory, "approval-removal-" + hash + ".json");
  await writeFile(deployment, JSON.stringify(manifest));
  const pin = join(directory, "fork.json");
  await writeFile(pin, JSON.stringify(pinned));
  const previous = process.env;
  process.env = { ...previous, DEMO_STATE_DIR: directory, FUSION_DEPLOYMENT_FILE: deployment, FUSION_BASE_FORK_FILE: pin,
    RPC_URL: endpoint };
  t.after(async () => {
    process.env = previous;
    await rm(root, { recursive: true, force: true });
  });

  const state = { present: true, inspections: 0 };
  const onChain: Record<string, unknown> = { executionVersion: 5, implementation: sender, executor: sender,
    settlementToken: fork.settlementToken, routeConfig: routes };
  const answer = (data: string) => {
    const read = strategy.parseTransaction({ data });
    assert(read);
    return strategy.encodeFunctionResult(read.name, [onChain[read.name]]);
  };
  const changes = new Map<number, Record<string, unknown>>();
  const senderDrops: unknown[] = [];
  const overrides: Record<string, unknown> = {};
  const drops: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, endpoint);
    const { method, params } = JSON.parse(String(options.body));
    if (method === "eth_chainId") state.inspections++;
    const { present, inspections } = state;
    const change = changes.get(inspections);
    const blocks: Record<string, unknown> = {
      [toQuantity(fork.blockNumber)]: { number: toQuantity(fork.blockNumber), hash: fork.blockHash },
      [toQuantity(deploymentBlock)]: { number: toQuantity(deploymentBlock), hash: id("deployment") },
      latest: change?.latestHead ?? head,
      [head.number]: change?.canonicalHead ?? head,
      [advancedHead.number]: advancedHead,
    };
    const results: Record<string, unknown> = {
      eth_call: method === "eth_call" ? answer(params[0].data) : undefined,
      eth_chainId: "0x7a69", anvil_nodeInfo: { forkConfig: { forkBlockNumber: fork.blockNumber } },
      eth_getBlockByNumber: blocks[params[0]],
      eth_getCode: "0x1234", eth_getTransactionCount: params[1] === head.number ? change?.pinnedNonce ?? "0x1" : "0x1",
      eth_getTransactionReceipt: null,
      eth_getTransactionByHash: present ? tx : null,
      txpool_status: { pending: "0x0", queued: present ? "0x1" : "0x0" },
      txpool_content: { pending: present ? { [sender]: { 24: tx } } : {}, queued: {} },
      anvil_dropTransaction: hash, anvil_removePoolTransactions: null, ...overrides, ...change,
    };
    if (method === "anvil_dropTransaction") {
      drops.push(params);
      if (results[method] === hash) state.present = false;
    }
    if (method === "anvil_removePoolTransactions") {
      senderDrops.push(params);
      state.present = false;
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result: results[method] });
  });

  return { root, directory, file, state, onChain, overrides, changes, drops, senderDrops };
}

for (const version of [5, 6] as const)
test(`V${version} local approval repair checks the factory version and its bindings before releasing the operation`, async t => {
  const { root, directory, file, state, onChain, drops } = await fixture(t, browserRpc);
  const path = join(directory, "manifest.json");
  const pinPath = join(directory, "base-pin.json");
  const env = { DISPOSABLE_VAULT_FORK: "1", RPC_URL:browserRpc };
  const run = (overrides: NodeJS.ProcessEnv = {}) => repairCli(["--v6", ...args], { ...env, ...overrides }, root);
  process.env.FUSION_DEPLOYMENT_FILE = path;
  process.env.FUSION_BASE_FORK_FILE = pinPath;
  const deployment = deployments[version];
  // A valid indexed.json is deliberately present. No failure of the browser fixture may select it.
  assert.deepEqual(await repairCli(args, { ...env, DEMO_STATE_DIR: directory, RPC_URL: browserRpc }, root),
    { kind: "error", error: "WRONG_BROWSER_FIXTURE" });
  assert.deepEqual(await run(), { kind: "error", error: "DEPLOYMENT_UNAVAILABLE" });
  await writeFile(path, JSON.stringify(manifest));
  assert.deepEqual(await run(), { kind: "error", error: "WRONG_BROWSER_FIXTURE" });
  await writeFile(path, JSON.stringify(deployment));
  assert.deepEqual(await run(), { kind: "error", error: "WRONG_PIN" });
  await writeFile(pinPath, JSON.stringify({ ...pinned, blockHash: id("other fork") }));
  assert.deepEqual(await run(), { kind: "error", error: "WRONG_PIN" });
  await writeFile(pinPath, JSON.stringify(pinned));
  for (const override of [
    { DISPOSABLE_VAULT_FORK: "0" }, { RPC_URL: "http://127.0.0.1:8545" },
    { RPC_URL: "http://127.0.0.1:18545" }, { DEMO_STATE_DIR: "/demo" },
    { FUSION_DEPLOYMENT_FILE: join(directory, "indexed.json") }, { FUSION_BASE_FORK_FILE: "/demo/fork.json" },
  ]) assert.deepEqual(await run(override), { kind: "error", error: "WRONG_BROWSER_FIXTURE" });
  assert.equal(state.inspections, 0);
  onChain.executionVersion = version;
  for (const [name, value] of Object.entries({
    executionVersion: version === 5 ? 6 : 5, implementation: factory, executor: factory, settlementToken: factory,
  })) {
    const correct = onChain[name];
    onChain[name] = value;
    assert.deepEqual(await run(), { kind: "error", error: "WRONG_FORK" }, name);
    onChain[name] = correct;
  }
  if (version === 6) {
    await writeFile(path, JSON.stringify({ ...deployment, routeConfigHash: id("wrong routes") }));
    assert.deepEqual(await run(), { kind: "error", error: "WRONG_FORK" });
  }
  assert.deepEqual(drops, []);
  await writeFile(path, JSON.stringify(deployment));
  const result = await run();
  assert.equal(result.kind, "ok");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), result.value);
  assert.deepEqual(drops, [[hash]]);
  assert.deepEqual(await (await GET(request("localhost:3100"))).json(), result.value);
  for (const key of ["DEMO_STATE_DIR", "FUSION_BASE_FORK_FILE"]) {
    const previous = process.env;
    process.env = { ...previous };
    delete process.env[key];
    assert.equal((await GET(request("localhost:3100"))).status, 409);
    process.env = previous;
  }
  await writeFile(path, JSON.stringify(manifest));
  assert.equal((await GET(request("localhost:3100"))).status, 409);
  await writeFile(path, JSON.stringify(deployment));
  assert.equal((await GET(request("localhost:3100"))).status, 200);
  onChain.executor = factory;
  assert.equal((await GET(request("localhost:3100"))).status, 409);
});

for (const version of [5, 6] as const)
test(`stage confirms a removed approval of a V${version} vault only while its factory matches the deployment`, async t => {
  const { state, onChain } = await fixture(t, "http://127.0.0.1:8545");
  state.present = false;
  onChain.executionVersion = version;
  const removal = { hash, sender, nonce: 24, chainId: 31337, target: fork.settlementToken, dataHash: keccak256(input),
    deploymentBlock, deploymentHash: id("deployment"), blockNumber: deploymentBlock + 1, blockHash: head.hash,
    nextNonce: 1, status: "removed", mode: "operator", poolBefore: 1, poolAfter: 0 };
  const evidence = JSON.stringify(removal);
  const pin = parseBasePin(pinned);
  assert(pin.kind === "ok");
  const runtime = (raw: unknown) => {
    const result = publicRuntime(pin.value, raw);
    assert(result.kind === "ok");
    return result.value;
  };
  const unverified = { kind: "error", error: "UNVERIFIED" };
  const current = runtime(deployments[version]);
  assert.deepEqual(await stageApproval(hash, evidence, current), { kind: "ok", value: removal });
  const deposit = runtime({ ...manifest, issuanceModel: "deposit", executionVersion: 2 });
  assert.deepEqual(await stageApproval(hash, evidence, deposit), unverified);
  onChain.implementation = factory;
  assert.deepEqual(await stageApproval(hash, evidence, current), unverified);
});

test("the approval check answers by deployment, and refused settings release nothing", async t => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("must not send"));
  const dev = createApprovalRemoval(settingsFrom(splitEnvironment));
  assert.equal((await dev(request())).status, 404);

  const stage = createApprovalRemoval(settingsFrom(stageEnvironment));
  const origin = stageEnvironment.PUBLIC_APP_ORIGIN;
  const ask = (query: string, site: string) =>
    stage(new Request(origin + "/api/local-approval-repair?hash=" + query, { headers: { "sec-fetch-site": site } }));
  assert.equal((await stage(request())).status, 403);
  assert.equal((await ask(hash, "cross-site")).status, 403);
  assert.equal((await ask("0x12", "same-origin")).status, 400);

  const refused = createApprovalRemoval(settingsFrom({ ...localEnvironment, DEMO_STATE_DIR: "relative" }));
  assert.equal((await refused(request("example.org"))).status, 403);
  assert.equal((await refused(request("localhost:3000", "same-origin", "0x12"))).status, 400);
  const response = await refused(request());
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { code: "WRONG_BROWSER_FIXTURE" });
});

test("only exact queued removals produce evidence and each same-origin GET independently rechecks the fork", async t => {
  const { directory, file, state, overrides, drops, senderDrops } = await fixture(t);
  assert.equal((await GET(request())).status, 404);
  assert.equal((await GET(request("example.org"))).status, 403);
  assert.equal((await GET(request("localhost:3000", "cross-site"))).status, 403);
  assert.equal((await GET(request("localhost:3000", "same-origin", hash + "&hash=" + hash))).status, 400);
  assert.equal((await repair(args, directory, "https://example.org")).kind, "error");
  assert.equal((await repair(args.slice(1), directory, rpc)).kind, "error");
  assert.equal((await repair(["--drop", hash, factory, "24"], directory, rpc)).kind, "error");
  for (const [method, value] of Object.entries({
    eth_chainId: "0x2105", eth_getTransactionReceipt: { transactionHash: hash },
    eth_getTransactionCount: "0x18", eth_getTransactionByHash: { ...tx, input: "0x" },
    txpool_status: { pending: "0x1", queued: "0x1" }, txpool_content: { pending: {} },
    anvil_nodeInfo: { forkConfig: { forkBlockNumber: 1 } },
  })) {
    overrides[method] = value;
    assert.equal((await repair(args, directory, rpc)).kind, "error", method);
    delete overrides[method];
  }
  assert.deepEqual(drops, []);

  const result = await repairCli(args, {
    DEMO_STATE_DIR: directory, RPC_URL: rpc, FUSION_DEPLOYMENT_FILE: join(directory, "deployment.json"),
  });
  assert.equal(result.kind, "ok");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), result.value);
  const response = await GET(request("127.0.0.1:3000"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), result.value);
  assert.equal(result.value.mode, "hash");
  await writeFile(file, JSON.stringify({ ...result.value, mode: undefined }));
  assert.equal((await GET(request())).status, 200);
  const deployment = process.env.FUSION_DEPLOYMENT_FILE;
  process.env.FUSION_DEPLOYMENT_FILE = join(directory, "missing.json");
  const undeployed = await GET(request());
  assert.equal(undeployed.status, 503);
  assert.deepEqual(await undeployed.json(), { code: "EVIDENCE_UNAVAILABLE" });
  process.env.FUSION_DEPLOYMENT_FILE = deployment;
  for (const [method, value] of Object.entries({
    eth_getTransactionByHash: tx, eth_getTransactionReceipt: {}, eth_getTransactionCount: "0x19",
    txpool_content: { pending: {}, queued: { [sender]: { 24: { ...tx, hash: id("replacement") } } } },
    eth_getBlockByNumber: { number: toQuantity(deploymentBlock), hash: id("other") },
  })) {
    overrides[method] = value;
    assert.equal((await GET(request())).status, 409, method);
    delete overrides[method];
  }
  await writeFile(file, JSON.stringify({ ...result.value, droppedHash: id("other") }));
  assert.equal((await GET(request())).status, 409);
  assert.deepEqual(drops, [[hash]]);

  await rm(file);
  for (const [method, value] of [["anvil_dropTransaction", null], ["eth_getTransactionByHash", tx]] as const) {
    state.present = true;
    overrides[method] = value;
    assert.equal((await repair(args, directory, rpc)).kind, "error");
    await assert.rejects(readFile(file), { code: "ENOENT" });
    assert.notEqual((await GET(request())).status, 200);
    delete overrides[method];
  }
  assert.deepEqual(senderDrops, []);
});

const soleArgs = ["--drop-sole-queued", hash, sender, "24"];

test("null hash reply never escalates and leaves the exact queued approval available for explicit operator repair", async t => {
  const { directory, file, state, overrides, drops, senderDrops } = await fixture(t);
  overrides.anvil_dropTransaction = null;
  assert.deepEqual(await repair(args, directory, rpc), { kind: "error", error: "DROP_UNVERIFIED" });
  assert.deepEqual(senderDrops, []);
  await assert.rejects(readFile(file), { code: "ENOENT" });

  state.inspections = 0;
  const result = await repair(soleArgs, directory, rpc);
  assert.equal(result.kind, "ok");
  assert.equal(state.inspections, 3);
  assert.deepEqual(drops, [[hash]]);
  assert.deepEqual(senderDrops, [[sender]]);
  assert.equal(result.value.mode, "sole-queued");
  assert.equal(result.value.rpcResult, null);
  assert.equal(result.value.poolBefore, 1);
  assert.equal(result.value.poolAfter, 0);
  assert.equal("droppedHash" in result.value, false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), result.value);
  assert.deepEqual(await (await GET(request())).json(), result.value);
  overrides.eth_getTransactionCount = "0x2";
  assert.equal((await GET(request())).status, 409);
  delete overrides.eth_getTransactionCount;
  for (const invalid of [{ droppedHash: hash }, { mode: "other" }, { rpcResult: hash }, { poolBefore: 2 }, { poolAfter: 1 }]) {
    await writeFile(file, JSON.stringify({ ...result.value, ...invalid }));
    assert.equal((await GET(request())).status, 409);
  }
});

test("sender-wide removal requires a sole exact approval and stable gap on both inspections", async t => {
  const { directory, file, state, changes, senderDrops, drops } = await fixture(t);
  const other = { ...tx, hash: id("other"), nonce: "0x19", input: "0x" };
  for (const inspection of [1, 2]) {
    for (const change of [
      ...[sender, factory].map(from => ({
        txpool_content: { pending: { [sender]: { 24: tx } }, queued: { [from]: { 25: { ...other, from } } } },
        txpool_status: { pending: 1, queued: 1 },
      })),
      { txpool_content: { pending: {}, queued: {} }, txpool_status: { pending: 0, queued: 0 } },
      { txpool_content: { pending: {}, queued: { [sender]: { 24: { ...tx, value: "0x1" } } } } },
      { eth_getTransactionCount: "0x2" },
      { pinnedNonce: "0x2" },
      { latestHead: advancedHead },
      { canonicalHead: { ...head, hash: id("reorg") } },
      { eth_getTransactionReceipt: { transactionHash: hash } },
    ]) {
      state.inspections = 0;
      changes.clear();
      changes.set(inspection, change);
      assert.equal((await repair(soleArgs, directory, rpc)).kind, "error");
      await assert.rejects(readFile(file), { code: "ENOENT" });
    }
  }
  assert.deepEqual(senderDrops, []);
  assert.deepEqual(drops, []);
});

test("sender-wide success requires a null result, empty pool, absent lookups and unchanged nonce and head", async t => {
  const { directory, file, state, changes, senderDrops } = await fixture(t);
  for (const change of [
    { anvil_removePoolTransactions: hash },
    { anvil_removePoolTransactions: undefined },
    { txpool_content: { pending: { [sender]: { 24: tx } }, queued: {} }, txpool_status: { pending: 1, queued: 0 } },
    { txpool_status: { pending: 0, queued: 1 } },
    { eth_getTransactionByHash: tx },
    { eth_getTransactionReceipt: {} },
    { eth_getTransactionCount: "0x2" },
    { latestHead: advancedHead },
    { canonicalHead: { ...head, hash: id("reorg") } },
    { pinnedNonce: "0x2" },
  ]) {
    state.inspections = 0;
    state.present = true;
    changes.clear();
    changes.set("anvil_removePoolTransactions" in change ? 2 : 3, change);
    const count = senderDrops.length;
    assert.equal((await repair(soleArgs, directory, rpc)).kind, "error");
    assert.equal(senderDrops.length, count + 1);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  }
});

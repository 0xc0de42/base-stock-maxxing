import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AbiCoder, Contract, ContractFactory, Interface, JsonRpcProvider, id, keccak256 } from "ethers";
import { hashSchema } from "@fusion/catalog-contracts";
import { z } from "zod";
import { forkClient } from "../../backend/src/indexing/fork-client.js";
import {
  localVerifier,
  type ForkProfile,
  type RegistrationEvidence,
} from "../../packages/catalog-contracts/src/fork-operations.js";
import { BASE_CLANKER_DEPLOYMENTS } from "../../packages/catalog-domain/src/clanker-deployments.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { ROUTE_TUPLE } from "../../packages/fusion-read/src/indexAbi.js";
import { openForkOperations } from "../../scripts/demo/fork-ops.cts";
import { createLocalRpcQueue } from "../../scripts/demo/local-rpc.cts";
import { bytecode, scopeId } from "../../scripts/indexer/anvil.mjs";
import { host, requireOk, startLoopbackFork } from "../../scripts/indexer/local.mjs";
import { deployWalletForkFixture } from "../../scripts/indexer/wallet-fixture.mjs";

const coder = AbiCoder.defaultAbiCoder();
const token = "0x000000000000000000000000000000000000dead";
const issuer = BASE_CLANKER_DEPLOYMENTS[0].factory.toLowerCase();
const position = 11;

// A fixture emitter on the local 8453 source copies calldata into a single
// TokenCreated log. The fork has to retrieve the real pre-pin receipt.
async function seedLaunch(rpc: string): Promise<RegistrationEvidence["launch"]> {
  const provider = new JsonRpcProvider(rpc, 8453, { staticNetwork: true });
  try {
    const account = await provider.getSigner(0);
    const topic = BASE_CLANKER_DEPLOYMENTS[0].tokenCreatedTopic;
    await provider.send("anvil_setCode", [issuer, "0x365f5f377f" + topic.slice(2) + "365fa100"]);
    const data = coder.encode(
      ["address", "uint256", "address", "string", "string", "uint256", "uint256", "address"],
      [token, position, account.address, "Local", "LOC", 1, 1, account.address],
    );
    const receipt = await (await account.sendTransaction({ to: issuer, data })).wait();
    assert.ok(receipt && receipt.status === 1 && receipt.logs.length === 1);
    const eventId = keccak256(
      coder.encode(
        ["string", "bytes32", "bytes32", "address", "uint256"],
        [scopeId, receipt.blockHash, receipt.hash, issuer, receipt.logs[0].index],
      ),
    );
    return {
      eventId,
      blockHash: receipt.blockHash,
      blockNumber: receipt.blockNumber,
      transactionHash: receipt.hash,
      transactionIndex: receipt.index,
      logIndex: receipt.logs[0].index,
    };
  } finally {
    provider.destroy();
  }
}

async function installRoute(provider: JsonRpcProvider, usdc: string, preview: string) {
  const account = await provider.getSigner(0);
  async function deploy(path: string, types: string, ...args: unknown[]) {
    const factory = new ContractFactory(["constructor(" + types + ")"], await bytecode("test/" + path), account);
    return (await factory.deploy(...args)).waitForDeployment();
  }
  const quote = new Contract(usdc, ["function mint(address,uint256)", "function approve(address,uint256)"], account);
  await (await quote.mint(account.address, 10_000_000n)).wait();
  await (await quote.approve(preview, 10_000_000n)).wait();
  const asset = await deploy("ExecutionFixtures.sol/ExecutionTestToken", "string,uint8", "Local", 18);
  await provider.send("anvil_setCode", [token, await provider.getCode(asset.target)]);
  const positions = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
  const nft = await deploy("LocalClankerRouteMocks.sol/RoutePositions", "");
  await provider.send("anvil_setCode", [positions, await provider.getCode(nft.target)]);
  const registrar = new Contract(positions, ["function set(uint256,address,address,uint24)"], account);
  await (await registrar.set(position, token, usdc, 10000)).wait();
  const pool = await deploy(
    "LocalClankerRouteMocks.sol/RouteV3Pool",
    "address,address,uint24,int24",
    usdc,
    token,
    10000,
    200,
  );
  const v3 = new Contract(
    "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
    ["function setPool(address,address,uint24,address)"],
    account,
  );
  await (await v3.setPool(usdc, token, 10000, pool.target)).wait();
}

// Lose one acknowledgement after Anvil has accepted the signed transaction.
// During reconciliation, make only its receipt appear to be on an orphan.
function interruptSubmission(rpc: string) {
  let writes = 0;
  let hash = "";
  let replace = true;
  let withholdVerifier = true;
  const relay = createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const response = await fetch(rpc, {
      method: "POST",
      redirect: "error",
      body,
      headers: { "content-type": "application/json" },
    });
    const reply = await response.text();
    if (body.includes('"eth_sendRawTransaction"')) {
      writes++;
      hash = z.object({ result: hashSchema }).parse(JSON.parse(reply)).result;
      res.destroy();
      return;
    }
    res.setHeader("content-type", "application/json");
    if (withholdVerifier && body.includes('"eth_accounts"')) {
      const changed = reply.replace(localVerifier, token);
      assert.notEqual(changed, reply);
      res.end(changed);
      return;
    }
    if (replace && hash && body.includes('"eth_getTransactionReceipt"') && body.includes(hash)) {
      const changed = reply.replace(/"blockHash":"0x[0-9a-f]{64}"/g, '"blockHash":"' + id("orphan") + '"');
      assert.notEqual(changed, reply);
      res.end(changed);
    } else res.end(reply);
  });
  return {
    relay,
    count: () => writes,
    enableSigner: () => {
      withholdVerifier = false;
    },
    recover: () => {
      replace = false;
    },
  };
}

test(
  "the launcher alone can register a verified pre-pin launch on a pruned disposable fork",
  { timeout: 60_000 },
  async (t) => {
    let launch: RegistrationEvidence["launch"] | undefined;
    const local = await startLoopbackFork({
      genesisNumber: 19_598_626,
      prepare: async (url) => {
        launch = await seedLaunch(url);
      },
    });
    t.after(local.stop);
    assert.ok(launch);
    const provider = new JsonRpcProvider(local.rpc, 31337, { staticNetwork: true, cacheTimeout: -1 });
    t.after(() => provider.destroy());
    const root = await mkdtemp(join(tmpdir(), "ops-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const queue = createLocalRpcQueue(Number(new URL(local.rpc).port), { readConcurrency: 2, postWriteDelayMs: 0 });
    const { pin } = local;
    const manifest = { ...(await deployWalletForkFixture(provider)), fork: pin };
    const runtime = requireOk(publicRuntime(pin, manifest));
    const { factory, executor } = manifest.contracts;
    const usdc = manifest.settlementToken;
    await installRoute(provider, usdc, manifest.preview);
    await provider.send("anvil_mine", ["0x40"]);
    const wallet = {
      pin,
      pinFile: join(root, "fork.json"),
      deploymentFile: join(root, "indexed.json"),
      runtimeSocket: join(root, "runtime", "api.sock"),
    };
    await writeFile(wallet.pinFile, JSON.stringify(pin));
    await writeFile(wallet.deploymentFile, JSON.stringify(manifest));
    await mkdir(join(root, "runtime"), { mode: 0o750 });
    await mkdir(join(root, "operations"), { mode: 0o750 });
    const api = createServer((req, res) => {
      assert.equal(req.url, "/api/v1/runtime");
      res.end(JSON.stringify(runtime));
    });
    const servers = [api, queue.server];
    t.after(() => {
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
    });
    api.listen(wallet.runtimeSocket);
    await once(api, "listening");
    await chmod(wallet.runtimeSocket, 0o660);
    queue.server.listen(0, host);
    await once(queue.server, "listening");
    const env = { APP_ENV: "dev", CHAIN_SCOPE_ID: scopeId, INDEX_GENERATION_ID: "g1" };
    const operations = requireOk(await openForkOperations(wallet, queue, env, root));
    servers.push(operations);
    const client = forkClient("dev", root);
    const { instanceId } = z.object({ instanceId: hashSchema }).parse(await provider.send("anvil_metadata", []));
    const head = await provider.getBlock("latest");
    assert.ok(head?.hash);
    const fork: ForkProfile = {
      policy: 2,
      profile: "dev",
      scopeId,
      generationId: "g1",
      chainId: 31337,
      runtimeGeneration: runtime.generation,
      pinNumber: pin.blockNumber,
      pinHash: pin.blockHash,
      instanceId,
      deploymentHash: manifest.receipts[0].blockHash,
      factory: factory.toLowerCase(),
      executor: executor.toLowerCase(),
      headHash: head.hash,
    };
    const ready = requireOk(await client.readiness(fork));
    assert.equal(ready.binding.verifier, localVerifier);
    const tokens = [usdc, token];
    const fees = [10000];
    const digest = keccak256(coder.encode([ROUTE_TUPLE], [[1, [], tokens, fees]]));
    const evidence: RegistrationEvidence = {
      fork,
      token,
      issuer,
      digest,
      route: { kind: "v3", tokens, fees },
      launch,
      positionId: String(position),
      expiresAtMs: Date.now() + 100_000,
    };
    for (const replaced of [
      { pinHash: id("pin") },
      { generationId: "g2" },
      { runtimeGeneration: "b".repeat(64) },
      { headHash: id("head") },
      { factory: token },
      { executor: token },
      { instanceId: id("other") },
      { deploymentHash: id("deployment") },
    ]) {
      const changed = { ...fork, ...replaced };
      assert.equal((await client.readiness(changed)).kind, "error");
    }
    const balance = await provider.getBalance(localVerifier);
    await provider.send("anvil_setBalance", [localVerifier, "0x0"]);
    assert.equal((await client.readiness(fork)).kind, "error");
    await provider.send("anvil_setBalance", [localVerifier, "0x" + balance.toString(16)]);
    const runtimeCode = await provider.getCode(executor);
    await provider.send("anvil_setCode", [executor, runtimeCode + "00"]);
    assert.equal((await client.readiness(fork)).kind, "error");
    await provider.send("anvil_setCode", [executor, runtimeCode]);
    for (const invalid of [
      { ...evidence, expiresAtMs: 1 },
      { ...evidence, digest: id("wrong") },
      { ...evidence, positionId: "12" },
      { ...evidence, launch: { ...launch, logIndex: 3 } },
      { ...evidence, launch: { ...launch, blockHash: id("replaced") } },
      { ...evidence, route: { ...evidence.route, fees: [3000] } },
    ])
      assert.notEqual((await client.register(invalid)).status, "ready");
    assert.equal(await provider.getTransactionCount(localVerifier), 0);
    const snapshot = await provider.send("evm_snapshot", []);
    const [first, duplicate] = await Promise.all([client.register(evidence), client.register(evidence)]);
    assert.equal(first.status, "ready", JSON.stringify(first));
    assert.deepEqual(duplicate, first);
    assert.equal(await provider.getTransactionCount(localVerifier), 1);
    const policy = new Contract(executor, ["function routeDigest(address) view returns(bytes32)"], provider);
    assert.equal(await policy.routeDigest(token), digest);
    const updated = { ...fork, headHash: first.hash };
    assert.equal((await client.register({ ...evidence, fork: updated })).status, "ready");
    assert.equal(await provider.getTransactionCount(localVerifier), 1);
    assert.equal((await client.register(evidence)).status, "unavailable");
    assert.deepEqual(await client.approval(updated, id("approval")), { kind: "error", error: "NO_EVIDENCE" });

    operations.close();
    await once(operations, "close");
    const sender = (await provider.getSigner(8)).address;
    const hash = id("test-approval");
    const data = new Interface(["function approve(address,uint256)"]).encodeFunctionData("approve", [
      factory,
      5_000_000n,
    ]);
    const proof = {
      chainId: 31337,
      hash,
      sender,
      nonce: 2,
      nextNonce: 0,
      target: usdc,
      dataHash: keccak256(data),
      deploymentBlock: manifest.deploymentBlock,
      deploymentHash: fork.deploymentHash,
      blockNumber: first.block,
      blockHash: first.hash,
      mode: "operator",
      status: "removed",
      poolBefore: 1,
      poolAfter: 0,
    };
    const stage = forkClient("stage", root);
    const stageFork = { ...updated, profile: "stage" } as const;
    const { relay, count, recover, enableSigner } = interruptSubmission(local.rpc);
    relay.listen(0, host);
    await once(relay, "listening");
    const endpoint = relay.address();
    assert.ok(endpoint && typeof endpoint === "object");
    const interrupted = createLocalRpcQueue(endpoint.port, { readConcurrency: 2, postWriteDelayMs: 0 });
    interrupted.server.listen(0, host);
    await once(interrupted.server, "listening");
    servers.push(relay, interrupted.server);
    const startStage = async () =>
      requireOk(await openForkOperations(wallet, interrupted, { ...env, APP_ENV: "stage" }, root));
    const beforeRestart = await startStage();
    servers.push(beforeRestart);
    const directory = join(root, "approval");
    const removal = join(directory, "removal");
    await mkdir(directory, { mode: 0o750 });
    assert.deepEqual(await stage.approval(stageFork, hash), { kind: "error", error: "NO_EVIDENCE" });
    await writeFile(removal, "malformed", { mode: 0o640 });
    assert.deepEqual(await stage.approval(stageFork, hash), { kind: "error", error: "UNVERIFIED" });
    await writeFile(removal + ".new", JSON.stringify(proof), { mode: 0o640 });
    await rename(removal + ".new", removal);
    assert.deepEqual(requireOk(await stage.approval(stageFork, hash)), proof);
    assert.equal((await stage.approval(stageFork, id("other"))).kind, "error");
    assert.equal((await stage.approval({ ...stageFork, instanceId: id("other") }, hash)).kind, "error");

    assert.equal(await provider.send("evm_revert", [snapshot]), true);
    const staged = { ...evidence, fork: { ...fork, profile: "stage" } } as const;
    assert.equal((await stage.readiness(staged.fork)).kind, "error");
    assert.deepEqual(await stage.register(staged), { status: "unavailable", reason: "REGISTRATION_DISABLED" });
    assert.equal(count(), 0);
    enableSigner();
    assert.equal(requireOk(await stage.readiness(staged.fork)).nonce, 0);
    assert.deepEqual(await stage.register(staged), { status: "retry", reason: "RPC_FAILURE" });
    assert.equal(count(), 1);
    const mined = await provider.getBlock("latest");
    assert.ok(mined?.hash);
    const retry = { ...evidence, fork: { ...stageFork, headHash: mined.hash } };
    const journal = join(root, "operations", "unresolved-registration.json");
    assert.equal((await stat(journal)).mode & 0o777, 0o600);
    const saved = JSON.parse(await readFile(journal, "utf8"));
    assert.deepEqual(Object.keys(saved).sort(), [
      "digest",
      "executor",
      "hash",
      "issuer",
      "kind",
      "positionId",
      "token",
    ]);
    assert.equal(saved.hash, mined.transactions[0]);
    beforeRestart.close();
    await once(beforeRestart, "close");
    servers.push(await startStage());
    assert.equal((await stage.readiness(retry.fork)).kind, "error");
    assert.deepEqual(await stage.register(retry), { status: "retry", reason: "RPC_FAILURE" });
    recover();
    await provider.send("anvil_mine", ["0x40"]);
    const latest = await provider.getBlock("latest");
    assert.ok(latest?.hash);
    assert.equal((await stage.register({ ...retry, fork: { ...retry.fork, headHash: latest.hash } })).status, "ready");
    assert.equal(count(), 1);
    assert.equal(await provider.getTransactionCount(localVerifier), 1);
    await assert.rejects(stat(journal), { code: "ENOENT" });
    await writeFile(journal, "{", { mode: 0o600 });
    assert.equal((await stage.readiness({ ...retry.fork, headHash: latest.hash })).kind, "error");
    assert.equal(count(), 1);
  },
);

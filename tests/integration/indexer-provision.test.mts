import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Contract, ContractFactory, JsonRpcProvider, keccak256 } from "ethers";
import { z } from "zod";
import { loadApplicationSettings } from "../../backend/src/indexing/config.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { parseReaderConfig } from "../../packages/indexer/reader/manifest.js";
import { multicall3, verification, type Fetcher } from "../../packages/indexer/reader/verification.js";
import { parseIndexerSettings } from "../../packages/indexer/settings.js";
import { verifySources } from "../../packages/indexer/src/deployment.js";
import { blockHash } from "../../packages/indexer/src/sources.js";
import { createLocalRpcQueue } from "../../scripts/demo/local-rpc.cts";
import { bytecode } from "../../scripts/indexer/anvil.mjs";
import { host, requireOk, startLoopbackFork, until } from "../../scripts/indexer/local.mjs";
import { provision } from "../../scripts/indexer/provision.mjs";
import { prepareService } from "../../scripts/indexer/service.mjs";
import { deployWalletForkFixture } from "../../scripts/indexer/wallet-fixture.mjs";

const common = {
  APP_ENV: "dev",
  CHAIN_SCOPE_ID: "dev:fork",
  INDEX_GENERATION_ID: "g1",
  DATABASE_SCHEMA: "ponder_g1",
  FUSION_VALUATION_INTERVAL_MS: "30000",
  PONDER_HOST: host,
  CATALOG_HOST: host,
  CATALOG_PORT: "3001",
  CATALOG_SHUTDOWN_TIMEOUT_MS: "3000",
  PUBLIC_APP_ORIGIN: "http://127.0.0.1:3000",
  BACKEND_AUTH_MODE: "token",
  BACKEND_SERVICE_TOKEN: "fixture-".repeat(5),
  NODE_OPTIONS: "--import=/app/scripts/register.mjs",
  PGHOST: "unsafe",
  RPC_URL: "unsafe",
  BASE_FORK_UPSTREAM_RPC_URL: "unsafe",
  WALLET_RPC_URL: "unsafe",
  PRIVATE_KEY: "unsafe",
  MIGRATOR_DATABASE_URL: "postgresql://migrator:fixture@postgres/db",
  PONDER_DATABASE_URL: "postgresql://ponder:fixture@postgres/db",
  POSTGRES_URL: "postgresql://postgres:admin@postgres/db",
  PONDER_PASSWORD: "admin",
  FUSION_PASSWORD: "admin",
  MIGRATOR_PASSWORD: "admin",
  READER_PASSWORD: "admin",
};

test("bootstrap and migration are independent of the fork, and expose only the selected credentials", async () => {
  const directory = join(tmpdir(), "no-index-mount");
  const init = requireOk(await prepareService("bootstrap", common, directory));
  assert.match(init.args[0], /backend\/dist\/migrator.mjs$/);
  assert.equal(init.args[1], "bootstrap");
  assert.deepEqual(Object.keys(init.env).sort(), [
    "FUSION_PASSWORD",
    "MIGRATOR_PASSWORD",
    "PONDER_PASSWORD",
    "POSTGRES_URL",
    "READER_PASSWORD",
  ]);
  const migrate = requireOk(await prepareService("migrate", common, directory));
  assert.deepEqual(migrate.env, { MIGRATOR_DATABASE_URL: common.MIGRATOR_DATABASE_URL });
  for (const role of ["api", "ponder", "reader", "publish", "unknown"])
    assert.equal((await prepareService(role, common, directory)).kind, "error");
});

test(
  "publish retries an unavailable local head but rejects invalid credentials before polling",
  { timeout: 15_000 },
  async (t) => {
    let requests = 0;
    const server = createServer((request, response) => {
      assert.equal(request.url, "/ready");
      requests++;
      response.writeHead(503).end();
    });
    server.listen(0, host);
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const socket = server.address();
    assert.ok(socket && typeof socket === "object");
    const url = "http://" + host + ":" + socket.port + "/sql";
    function publish(ponder: string) {
      const child = spawn(process.execPath, ["--import", "tsx", "packages/indexer/db/command.ts", "publish"], {
        env: {
          MIGRATOR_DATABASE_URL: common.MIGRATOR_DATABASE_URL,
          PONDER_DATABASE_URL: ponder,
          DATABASE_SCHEMA: common.DATABASE_SCHEMA,
          PONDER_SQL_URL: url,
          CHAIN_SCOPE_ID: common.CHAIN_SCOPE_ID,
          INDEX_GENERATION_ID: common.INDEX_GENERATION_ID,
        },
      });
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
      return child;
    }
    const refused = publish(common.MIGRATOR_DATABASE_URL);
    assert.deepEqual(await once(refused, "exit"), [1, null]);
    assert.equal(requests, 0);
    const pending = publish("postgresql://ponder:other@postgres/db");
    await until("publish retry", () => requests === 2, 6000);
    pending.kill("SIGTERM");
    assert.deepEqual(await once(pending, "exit"), [null, "SIGTERM"]);
  },
);

async function installMulticall(provider: JsonRpcProvider) {
  const require = createRequire(import.meta.url);
  const constants: unknown = require(join(dirname(require.resolve("viem")), "constants/contracts.js"));
  const { multicall3Bytecode } = z.object({ multicall3Bytecode: z.string() }).parse(constants);
  const deployed = await new ContractFactory([], multicall3Bytecode, await provider.getSigner(0)).deploy();
  await deployed.waitForDeployment();
  await provider.send("anvil_setCode", [multicall3, await provider.getCode(await deployed.getAddress())]);
}

async function previousIndex(provider: JsonRpcProvider, quote: string) {
  const signer = await provider.getSigner(0);
  const execution = new ContractFactory(
    ["constructor(address)"],
    await bytecode("test/FusionCoreMocks.sol/FusionTestExecution"),
    signer,
  );
  const executor = await execution.deploy("0x498581fF718922c3f8e6A244956aF099B2652b2b");
  const first = await executor.deploymentTransaction()?.wait();
  assert.ok(first);
  const factory = await new ContractFactory(
    ["constructor(address,address)"],
    await bytecode("index/IndexFactory.sol/IndexFactory"),
    signer,
  ).deploy(quote, executor.target);
  const creation = await factory.deploymentTransaction()?.wait();
  assert.ok(creation);
  const implementation = z
    .string()
    .parse(
      await new Contract(
        factory.target,
        ["function implementation() view returns(address)"],
        provider,
      ).implementation(),
    );
  return {
    creation,
    manifest: {
      schemaVersion: 1,
      chainId: 31337,
      issuanceModel: "deposit",
      executionVersion: 2,
      deploymentBlock: first.blockNumber,
      settlementToken: quote,
      contracts: { factory: await factory.getAddress(), implementation, executor: await executor.getAddress() },
    },
  };
}

test("the private queue provisions a pruned fork before API or wallet readiness", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "indexer-provision-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "index");
  await mkdir(directory, { mode: 0o750 });
  const file = join(directory, "binding.json");
  const fork = await startLoopbackFork();
  t.after(fork.stop);
  const queue = createLocalRpcQueue(Number(new URL(fork.rpc).port), { readConcurrency: 3, postWriteDelayMs: 0 });
  queue.server.listen(0, host);
  await once(queue.server, "listening");
  t.after(() => {
    queue.server.closeAllConnections();
    queue.server.close();
  });
  const socket = queue.server.address();
  assert.ok(socket && typeof socket === "object");
  const url = "http://" + host + ":" + socket.port;
  const provider = new JsonRpcProvider(url, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
  t.after(() => provider.destroy());
  await installMulticall(provider);
  const previous = await deployWalletForkFixture(provider);
  const v2 = await previousIndex(provider, previous.settlementToken);
  const active = await deployWalletForkFixture(provider);
  const native = await nativeDeployment(provider, active.settlementToken);
  const manifest = {
    ...active,
    fork: fork.pin,
    previousVaultDeployments: [previous],
    previousIndexDeployment: v2.manifest,
    accounts: [{ privateKey: "unsafe" }],
    upstream: "unsafe",
  };
  const env = {
    ...common,
    FUSION_BASE_FORK_FILE: join(root, "pin.json"),
    FUSION_DEPLOYMENT_FILE: join(root, "indexed.json"),
    FUSION_IDENTITY_DIRECTORY: root,
  };
  await writeFile(env.FUSION_BASE_FORK_FILE, JSON.stringify(fork.pin));
  const save = (value: unknown) => writeFile(env.FUSION_DEPLOYMENT_FILE, JSON.stringify(value));
  await save(manifest);
  await provider.send("anvil_mine", ["0x40"]);
  const head = await provider.getBlock("latest");
  assert.ok(head?.hash);
  const methods = new Set<string>();
  const forward: Fetcher = async (input, init) => {
    assert.equal(String(input), "http://127.0.0.1:8545/");
    const { method, params } = z
      .object({ method: z.string(), params: z.array(z.unknown()).default([]) })
      .parse(JSON.parse(String(init?.body)));
    methods.add(method);
    if (method === "eth_getCode" || method === "eth_call")
      assert.deepEqual(params[1], { blockHash: head.hash, requireCanonical: true });
    return fetch(url, init);
  };
  requireOk(await provision(env, directory, forward));
  const clean = await readFile(file, "utf8");
  assert.doesNotMatch(clean, /unsafe|accounts|receipts|privateKey|postgres|http:|demoVaults/);
  assert.deepEqual(await readdir(directory), ["binding.json"]);
  assert.equal((await stat(file)).mode & 0o777, 0o640);

  const service = async (role: string, user: string) =>
    requireOk(
      await prepareService(
        role,
        {
          ...env,
          DATABASE_URL: `postgresql://${user}:fixture@postgres/db`,
        },
        directory,
      ),
    );
  const api = await service("api", "fusion");
  const reader = await service("reader", "chain_reader");
  const ponder = await service("ponder", "ponder");
  const publish = await service("publish", "migrator");
  for (const app of [api, reader, ponder, publish])
    assert.doesNotMatch(JSON.stringify(app.env), /unsafe|NODE_OPTIONS|admin|DEPLOYMENT_FILE|FORK_FILE|PASSWORD/);
  assert.deepEqual(publish.env, {
    MIGRATOR_DATABASE_URL: common.MIGRATOR_DATABASE_URL,
    PONDER_DATABASE_URL: common.PONDER_DATABASE_URL,
    DATABASE_SCHEMA: common.DATABASE_SCHEMA,
    CHAIN_SCOPE_ID: common.CHAIN_SCOPE_ID,
    INDEX_GENERATION_ID: common.INDEX_GENERATION_ID,
    PONDER_SQL_URL: "http://ponder:42069/sql",
  });
  assert.match(api.args[0], /backend\/dist\/server\.cjs$/);
  assert.match(reader.args[0], /backend\/dist\/reader\.mjs$/);
  assert.match(ponder.cwd, /packages\/indexer$/);
  assert.match(ponder.command, /node_modules\/\.bin\/ponder$/);
  assert.deepEqual(ponder.args, ["start", "--hostname", host]);
  const config = requireOk(await loadApplicationSettings(api.env));
  const proof = requireOk(parseReaderConfig(reader.env));
  const indexer = requireOk(parseIndexerSettings(ponder.env));
  assert.equal(indexer.mode, "local");
  await t.test("disabled launch indexing omits the shared window and archive credential", async () => {
    const stockOnly = requireOk(
      await prepareService("ponder", {
        ...env,
        DATABASE_URL: ponder.env.DATABASE_URL,
        CLANKER_INDEX_ENABLED: "0",
        CLANKER_BACKFILL_HOURS: "2",
        PONDER_BASE_RPC_URL: "https://archive.invalid/secret",
      }, directory),
    );
    assert.equal(stockOnly.env.PONDER_BASE_RPC_URL, undefined);
    assert.equal(stockOnly.env.CLANKER_BACKFILL_HOURS, undefined);
    const local = requireOk(parseIndexerSettings(stockOnly.env));
    assert.equal(local.mode, "local");
    assert.equal(local.base.kind, "none");
  });
  assert.deepEqual(indexer.sources, proof.manifest.sources);
  assert.deepEqual(
    indexer.sources.map((s) => s.issuanceModel),
    ["clanker-vault", "clanker-vault", "deposit"],
  );
  assert.equal(indexer.sources[2].deploymentBlock, v2.creation.blockNumber);
  assert.equal(indexer.sources[2].anchorHash, v2.creation.blockHash);
  assert.equal(config.expected.deploymentHash, active.receipts[0].blockHash);
  assert.equal(config.expected.manifestHash, proof.manifestHash);
  assert.equal(config.expected.instanceId, proof.instanceId);
  assert.equal(config.expected.runtime.generation, requireOk(publicRuntime(fork.pin, manifest)).generation);
  assert.equal(proof.manifest.preview?.codeHash, keccak256(await provider.getCode(active.preview)));
  assert.equal(proof.manifest.multicallCodeHash, keccak256(await provider.getCode(multicall3)));
  assert.equal(proof.manifest.settlementCodeHash, keccak256(await provider.getCode(active.settlementToken)));
  assert.equal(requireOk(await verification(proof, forward).verify()).hash, head.hash);
  assert.equal(requireOk(await verifySources({ ...indexer, rpcUrl: url })).hash, head.hash);
  assert.deepEqual([...methods].sort(), [
    "anvil_metadata",
    "eth_call",
    "eth_chainId",
    "eth_getBlockByNumber",
    "eth_getCode",
    "eth_getTransactionReceipt",
  ]);

  await t.test("wrong profiles, generations, node overrides and public SQL listeners fail closed", async () => {
    for (const patch of [
      { APP_ENV: "stage" },
      { INDEX_GENERATION_ID: "g2" },
      { CHAIN_SCOPE_ID: "other" },
      { EXPECTED_CHAIN_ID: "8453" },
    ])
      assert.equal((await prepareService("api", { ...env, ...patch }, directory)).kind, "error");
    assert.equal(
      (await prepareService("reader", { ...env, CHAIN_READER_RPC_URL: "http://127.0.0.1:8546" }, directory)).kind,
      "error",
    );
    for (const ip of ["0.0.0.0", "8.8.8.8", "example.org"])
      assert.equal((await prepareService("ponder", { ...env, PONDER_HOST: ip }, directory)).kind, "error");
    await chmod(file, 0o644);
    assert.equal((await prepareService("api", env, directory)).kind, "error");
    await chmod(file, 0o640);
    await writeFile(
      file,
      clean.replace(/"runtimeGeneration":"[0-9a-f]+"/, '"runtimeGeneration":"' + "0".repeat(64) + '"'),
    );
    assert.equal((await prepareService("api", env, directory)).kind, "error");
    await writeFile(file, clean);
  });

  await t.test(
    "missing evidence, a changed anchor, instance or pin cannot replace the last verified file",
    async () => {
      for (const patch of [
        { instance: head.hash },
        { fork: { ...fork.pin, blockHash: head.hash } },
        { receipts: active.receipts.slice(0, 1) },
        { receipts: [{ ...active.receipts[0], blockHash: head.hash }, active.receipts[1]] },
        { deploymentBlock: v2.creation.blockNumber },
        { routePolicyVersion: 1 },
        { preview: previous.preview },
        { previousVaultDeployments: [{ ...previous, deploymentBlock: active.deploymentBlock }] },
      ]) {
        await save({ ...manifest, ...patch });
        assert.equal((await provision(env, directory, forward)).kind, "error");
        assert.equal(await readFile(file, "utf8"), clean);
      }
      await save(manifest);
      let seen = false;
      const changed: Fetcher = async (input, init) => {
        const response = await forward(input, init);
        if (!String(init?.body).includes("anvil_metadata")) return response;
        const value = z.looseObject({ result: z.looseObject({ instanceId: blockHash }) }).parse(await response.json());
        if (seen) value.result.instanceId = blockHash.parse(head.hash);
        seen = true;
        return Response.json(value);
      };
      assert.deepEqual(await provision(env, directory, changed), {
        kind: "error",
        error: { code: "BINDING_HEAD_CHANGED" },
      });
      assert.equal(await readFile(file, "utf8"), clean);
    },
  );
  await t.test("a native bundle and companion index retain one separate native registration source", async () => {
    const bundle = join(root, "deployments.json");
    await writeFile(
      bundle,
      JSON.stringify({ schemaVersion: 2, defaultVenue: "clanker", deployments: { clanker: native } }),
    );
    const input = { ...env, FUSION_DEPLOYMENT_FILE: bundle, FUSION_INDEX_DEPLOYMENT_FILE: env.FUSION_DEPLOYMENT_FILE };
    requireOk(await provision(input, directory, forward));
    const settings = requireOk(parseIndexerSettings((await service("ponder", "ponder")).env));
    assert.equal(settings.mode, "local");
    assert.deepEqual(
      settings.sources.map((item) => item.issuanceModel),
      ["clanker-vault", "clanker-vault", "deposit", "native"],
    );
    assert.equal(settings.sources[3].contracts.factory, native.contracts.factory.toLowerCase());
    assert.equal(settings.sources[3].deploymentBlock, native.deploymentBlock + 5);
    assert.equal(requireOk(await verifySources({ ...settings, rpcUrl: url })).hash, head.hash);
  });
});

async function nativeDeployment(provider: JsonRpcProvider, settlementToken: string) {
  const signer = await provider.getSigner(0);
  async function deploy(path: string, types: string, ...args: unknown[]) {
    const factory = new ContractFactory(["constructor(" + types + ")"], await bytecode(path), signer);
    const tx = await (await factory.deploy(...args)).deploymentTransaction()?.wait();
    assert.ok(tx?.contractAddress);
    return tx.contractAddress;
  }
  const poolManager = "0x498581fF718922c3f8e6A244956aF099B2652b2b";
  const mocks = "test/ClankerMocks.sol/";
  const escrow = await deploy(mocks + "ClankerFeeEscrowMock", "address", poolManager);
  const hook = await deploy(mocks + "ClankerHookMock", "address,address", poolManager, escrow);
  const buy = await deploy(mocks + "ClankerBuyAdapterMock", "address,address", poolManager, hook);
  const registry = await deploy(
    mocks + "ClankerNativeFactoryMock",
    "address,address,address,address",
    poolManager,
    hook,
    buy,
    settlementToken,
  );
  await (await new Contract(hook, ["function wire(address,address)"], signer).wire(registry, buy)).wait();
  await (await new Contract(escrow, ["function setHook(address)"], signer).setHook(hook)).wait();
  await (await new Contract(buy, ["function setFactory(address)"], signer).setFactory(registry)).wait();
  const maxSupply = String(10n ** 24n);
  const inventory = await deploy("common/FusionInventory.sol/FusionInventory", "address", poolManager);
  const deploymentBlock = await provider.getBlockNumber();
  const executor = await deploy("test/FusionCoreMocks.sol/FusionTestExecution", "address", poolManager);
  const guard = await deploy("test/FusionCoreMocks.sol/FusionTestGuard", "");
  const adapter = await deploy(
    "clanker/FusionClankerAdapter.sol/FusionClankerAdapter",
    "address,address",
    registry,
    buy,
  );
  const implementation = await deploy(
    "common/FusionVault.sol/FusionVault",
    "address,uint256,address,address,address,address",
    settlementToken,
    maxSupply,
    adapter,
    executor,
    guard,
    inventory,
  );
  const factory = await deploy("clanker/FusionClankerFactory.sol/FusionClankerFactory", "address", implementation);
  return {
    schemaVersion: 1,
    venue: "clanker",
    chainId: 31337,
    executionVersion: 2,
    native: { poolManager },
    maxSupply,
    settlementToken,
    deploymentBlock,
    contracts: { inventory, executor, guard, adapter, implementation, factory },
  };
}

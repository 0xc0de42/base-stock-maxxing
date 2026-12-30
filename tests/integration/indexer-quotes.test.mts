import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { some } from "@fusion/catalog-contracts";
import { AbiCoder, Contract, ContractFactory, Interface, JsonRpcProvider, keccak256 } from "ethers";
import { Pool } from "pg";
import { z } from "zod";
import { resolveRoutes } from "../../backend/src/indexing/routes/jobs.js";
import { routeStatus, selectRoute, updateVerifier } from "../../backend/src/indexing/routes/status.js";
import { fork as forkProfile, localVerifier } from "../../packages/catalog-contracts/src/fork-operations.js";
import { V4_BASKET_QUOTER_ABI } from "../../packages/fusion-read/src/routeQuotes.js";
import { parseReaderConfig } from "../../packages/indexer/reader/manifest.js";
import { routeWake } from "../../packages/indexer/reader/route-wake.js";
import { createChainReader } from "../../packages/indexer/reader/runtime.js";
import { multicall3, type Fetcher } from "../../packages/indexer/reader/verification.js";
import { blockHash, forkPin, localSources } from "../../packages/indexer/src/sources.js";
import { bytecode, scopeId } from "../../scripts/indexer/anvil.mjs";
import { requireOk, startLoopbackFork, startPonder } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { deployWalletForkFixture } from "../../scripts/indexer/wallet-fixture.mjs";

const issuer = "0xe85a59c628f7d27878aceb4bf3b35733630083a9";
const hook = "0xb429d62f8f3bffb98cdb9569533ea23bf0ba28cc";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const manager = "0x498581ff718922c3f8e6a244956af099b2652b2b";
const quoter = "0x0d5e0f971ed27fbff6c2837bf31316121532048d";
const key = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const generationId = "gquotes";

async function seed(upstream: string) {
  const provider = new JsonRpcProvider(upstream, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
  try {
    const operator = await provider.getSigner();
    const tokenFactory = new ContractFactory(
      ["constructor(string,uint8)"],
      await bytecode("test/ExecutionFixtures.sol/ExecutionTestToken"),
      operator,
    );
    const asset = await tokenFactory.deploy("V4", 18);
    await asset.waitForDeployment();
    const token = (await asset.getAddress()).toLowerCase();
    const registry = await new ContractFactory(
      [],
      await bytecode("test/LocalClankerRouteMocks.sol/RouteV4Registry"),
      operator,
    ).deploy();
    await registry.waitForDeployment();
    await provider.send("anvil_setCode", [issuer, await provider.getCode(await registry.getAddress())]);
    const [currency0, currency1] = [token, usdc].sort();
    const pool = { currency0, currency1, fee: 0x800000, tickSpacing: 200, hooks: hook };
    const factory = new Contract(issuer, [`function set(address,${key})`], operator);
    const receipt = await (await factory.set(token, pool)).wait();
    const launch = z.object({ hash: blockHash, blockHash, blockNumber: z.int().positive() }).parse(receipt);
    return { token, pool, launch };
  } finally {
    provider.destroy();
  }
}

test("loopback V4 discovery, quote review, sale failure and recovery simulate the real verifier without a write", async (t) => {
  let seeded: Awaited<ReturnType<typeof seed>> | undefined;
  const fork = await startLoopbackFork({
    prepare: async (upstream) => {
      seeded = await seed(upstream);
    },
  });
  t.after(() => fork.stop());
  assert.ok(seeded);
  const { token, pool, launch } = seeded;
  const provider = new JsonRpcProvider(fork.rpc, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
  t.after(() => provider.destroy());
  const manifest = await deployWalletForkFixture(provider);
  const operator = await provider.getSigner();
  const liquidity = new Contract(manager, [`function setLiquidity(${key},uint128)`], operator);
  await (await liquidity.setLiquidity(pool, 72)).wait();

  // Use viem's actual Multicall3. The existing native registry fixture
  // implements the quoter's poolManager() binding on this empty fork.
  const require = createRequire(import.meta.url);
  const constants: unknown = require(join(dirname(require.resolve("viem")), "constants/contracts.js"));
  const creation = z.object({ multicall3Bytecode: z.string() }).parse(constants).multicall3Bytecode;
  const multicall = await new ContractFactory([], creation, operator).deploy();
  await multicall.waitForDeployment();
  const code = await provider.getCode(await multicall.getAddress());
  await provider.send("anvil_setCode", [multicall3, code]);
  await provider.send("anvil_setCode", [quoter, await provider.getCode("0x572e88d3cd7f23e4241eb6cedd96667271bf09a0")]);
  await provider.send("anvil_mine", ["0x1"]);
  const { instanceId } = z.object({ instanceId: blockHash }).parse(await provider.send("anvil_metadata", []));
  const pin = forkPin.parse({ blockNumber: fork.pin.blockNumber, blockHash: fork.pin.blockHash, instance: instanceId });
  const head = await provider.getBlock("latest");
  assert.ok(head?.hash);
  const { contracts, receipts } = manifest;
  const codeHash = async (address: string) => keccak256(await provider.getCode(address));
  const sources = localSources.parse([
    {
      chainId: 31337,
      contracts,
      issuanceModel: "clanker-vault",
      executionVersion: 5,
      routePolicyVersion: 1,
      settlementToken: usdc,
      deploymentBlock: receipts[0].blockNumber,
      anchorHash: receipts[0].blockHash,
      codeHashes: {
        executor: await codeHash(contracts.executor),
        factory: await codeHash(contracts.factory),
        implementation: await codeHash(contracts.implementation),
      },
      executorDeployment: {
        deploymentBlock: receipts[1].blockNumber,
        anchorHash: receipts[1].blockHash,
        verifier: localVerifier,
      },
    },
  ]);
  const pg = requireOk(await startPostgres());
  const controller = new AbortController();
  const { signal } = controller;
  const readerPool = new Pool({ connectionString: pg.urls.chain_reader });
  const admin = new Pool({ connectionString: pg.urls.migrator });
  const fusion = { scopeId, generationId, signal, pool: new Pool({ connectionString: pg.urls.fusion }) };
  const wake = routeWake(pg.urls.chain_reader, signal, () => assert.fail("LISTEN connection dropped"));
  t.after(async () => {
    controller.abort();
    await Promise.all([wake.close(), readerPool.end(), admin.end(), fusion.pool.end()]);
    requireOk(await pg.stop());
  });
  const config = requireOk(
    parseReaderConfig({
      CHAIN_SCOPE_ID: scopeId,
      INDEX_GENERATION_ID: generationId,
      DATABASE_URL: pg.urls.chain_reader,
      EXPECTED_CHAIN_ID: "31337",
      CHAIN_READER_RPC_URL: "http://127.0.0.1:8545",
      FUSION_VALUATION_INTERVAL_MS: "15000",
      CHAIN_READER_MANIFEST: JSON.stringify({
        profile: "dev",
        pin,
        sources,
        runtimeGeneration: "f".repeat(64),
        settlementCodeHash: await codeHash(usdc),
        multicallCodeHash: keccak256(code),
      }),
    }),
  );
  const ponder = await startPonder(sources, fork.rpc, pg.urls.ponder, generationId, undefined, pin);
  try {
    requireOk(await pg.publish(await ponder.ready(head.hash)));
  } finally {
    await ponder.stop();
  }

  // Stand in for the future Base stream using the real seeded registry tx.
  await admin.query(`CREATE TABLE chain_v1.coverage_fixture AS SELECT * FROM chain_v1.route_coverage;
    CREATE TABLE chain_v1.launch_fixture AS SELECT * FROM chain_v1.route_launch;
    CREATE OR REPLACE VIEW chain_v1.route_launch AS SELECT * FROM chain_v1.launch_fixture;
    CREATE OR REPLACE VIEW chain_v1.route_coverage AS SELECT * FROM chain_v1.coverage_fixture`);
  await admin.query("INSERT INTO chain_v1.coverage_fixture VALUES ($1,$2,'base',$3,$4,1,$3,true)", [
    scopeId,
    generationId,
    pin.blockNumber,
    pin.blockHash,
  ]);
  const event = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["string", "bytes32", "bytes32", "address", "uint256"],
      [scopeId, launch.blockHash, launch.hash, issuer, 0],
    ),
  );
  await admin.query(
    `INSERT INTO chain_v1.launch_fixture
    (scope_id,generation_id,stream_id,event_id,token,issuer,version,paired,block_number,block_hash,transaction_hash,transaction_index,log_index)
    VALUES($1,$2,'base',$3,$4,$5,'v4',$6,$7,$8,$9,0,0)`,
    [scopeId, generationId, event, token, issuer, usdc, launch.blockNumber, launch.blockHash, launch.hash],
  );

  let saleFails = false;
  const quotes = new Interface(V4_BASKET_QUOTER_ABI);
  const observed: string[] = [];
  // Stand in for Uniswap's quoter only. All structural, liquidity, executor
  // and verifier calls below go to the actual isolated chain.
  const forward: Fetcher = async (_, init) => {
    const { id, method, params } = z
      .object({
        method: z.enum([
          "eth_call",
          "eth_getCode",
          "eth_getBlockByNumber",
          "eth_chainId",
          "anvil_metadata",
          "eth_getTransactionReceipt",
        ]),
        id: z.number(),
        params: z.array(z.unknown()).default([]),
      })
      .parse(JSON.parse(String(init?.body)));
    if (method === "eth_call" || method === "eth_getCode")
      assert.deepEqual(params[1], { blockHash: head.hash, requireCanonical: true });
    if (method === "eth_call") {
      const tx = z.object({ to: z.string(), data: z.string(), from: z.string().optional() }).parse(params[0]);
      if (tx.from) {
        assert.equal(tx.from, localVerifier);
        assert.equal(tx.to, contracts.executor.toLowerCase());
        observed.push("simulation");
      }
      if (tx.to === quoter) {
        const call = quotes.parseTransaction({ data: tx.data });
        assert.ok(call);
        const [args] = call.args;
        assert.equal(args.exactCurrency.toLowerCase(), token);
        assert.equal(args.exactAmount, 1_000_000n);
        assert.equal(args.path[0].intermediateCurrency.toLowerCase(), usdc);
        observed.push(call.name);
        if (call.name === "quoteExactInput" && saleFails)
          return Response.json({ jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted", data: "0x" } });
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: quotes.encodeFunctionResult(call.name, [1_000_000n, 120_000n]),
        });
      }
    }
    return fetch(fork.rpc, init);
  };
  const reader = createChainReader(config, readerPool, forward);
  const drain = async () => requireOk(await reader.routes(signal));
  const nonce = await provider.getTransactionCount(localVerifier);
  requireOk(await reader.verify());
  const binding = forkProfile.parse(
    (await fusion.pool.query("SELECT fork FROM fusion_app.route_execution")).rows[0]?.fork,
  );
  const { executor, factory } = binding;
  const request = { chainId: 31337, factory, executor, token } as const;
  const now = Date.now();
  requireOk(
    await updateVerifier(
      fusion,
      binding,
      some({
        binding: { fork: binding, policy: 1, verifier: localVerifier, implementation: "LocalClankerVaultExecution" },
        observedAtMs: now,
        expiresAtMs: now + 30_000,
      }),
    ),
  );
  assert.equal(requireOk(await resolveRoutes(fusion)), 0);
  const initial = await drain();
  assert.equal(initial.structural, 3);
  assert.equal(initial.quotes, 0);
  assert.equal(requireOk(await resolveRoutes(fusion)), 1);
  const first = await drain();
  assert.equal(first.structural, 0);
  assert.deepEqual(observed, ["quoteExactOutput", "quoteExactInput", "simulation"]);
  assert.deepEqual(await routeStatus(fusion, request), { status: "registration_required" });
  assert.equal((await drain()).writes, 0);

  // An explicit review must make fresh quotes even at an idle hash.
  await wake.subscribe();
  await wake.wait(1);
  saleFails = true;
  const selection = selectRoute(fusion, request);
  await wake.wait(2_000);
  const failed = await drain();
  assert.equal(failed.structural, 0);
  assert.equal(failed.simulations, 0);
  assert.equal(failed.quotes, 2);
  assert.deepEqual(await selection, { kind: "error", error: { status: "unavailable", reason: "SALE_FAILED" } });
  assert.equal((await drain()).writes, 0);

  // A separate process gets the saved path, even after negative evidence.
  saleFails = false;
  const restarted = createChainReader(config, readerPool, forward);
  requireOk(await restarted.verify());
  await fusion.pool.query(`INSERT INTO fusion_app.route_review (job_id,revision,route_digest,block_hash)
    SELECT id,revision,route_digest,block_hash FROM fusion_app.saved_route`);
  const refreshed = requireOk(await restarted.routes(signal));
  assert.equal(refreshed.structural, 0);
  assert.equal(refreshed.simulations, 1);
  assert.deepEqual(await routeStatus(fusion, request), { status: "registration_required" });
  assert.equal(await provider.getTransactionCount(localVerifier), nonce);
  assert.equal(await provider.getBlockNumber(), head.number);
});

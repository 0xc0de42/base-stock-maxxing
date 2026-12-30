import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AbiCoder, Contract, ContractFactory, JsonRpcProvider, id, keccak256 } from "ethers";
import { Client } from "pg";
import { createPublicClient, http } from "viem";
import { z } from "zod";
import { BASE_CLANKER_DEPLOYMENTS } from "../../packages/catalog-domain/src/clanker-deployments.js";
import { encodeExecutionRoute, parseExecutionRoute } from "../../packages/fusion-read/src/executionRoutes.js";
import { FEE_VAULT_FACTORY_ABI, ROUTE_TUPLE } from "../../packages/fusion-read/src/indexAbi.js";
import { blockHash, forkPin, localSources } from "../../packages/indexer/src/sources.js";
import { clankerMarket, eventLog, routeRegistration } from "../../packages/indexer/ponder.schema.js";
import { trimTraces } from "../../scripts/demo/chain-state.cts";
import { bytecode } from "../../scripts/indexer/anvil.mjs";
import { atHead } from "../../scripts/indexer/at-head.mjs";
import { requireOk, startFusion, startLoopbackFork, startPonder } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { auditRpc } from "../../scripts/indexer/replay-recovery.mjs";
import { deployWalletForkFixture } from "../../scripts/indexer/wallet-fixture.mjs";

const manager = "0x498581fF718922c3f8e6A244956aF099B2652b2b";
const hook = "0x5E320eA6278107968C119942E57d876c5F922AcC";
const weth = "0x4200000000000000000000000000000000000006";
const positions = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
const v3 = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const router = "0x2626664c2603336E57B271c5C0b26F421741e481";
const issuer = Object.fromEntries(BASE_CLANKER_DEPLOYMENTS.map((row) => [row.version, row.factory]));
const key = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const positionId = (1n << 200n) + 11n;

async function populate(provider: JsonRpcProvider) {
  const manifest = await deployWalletForkFixture(provider);
  const operator = await provider.getSigner(0);
  const verifier = await provider.getSigner(16);
  const { factory, implementation, executor } = manifest.contracts;
  const [factoryReceipt, executorReceipt] = manifest.receipts;
  const usdc = manifest.settlementToken;
  const codeHash = async (address: string) => keccak256(await provider.getCode(address));
  const sources = localSources.parse([
    {
      issuanceModel: manifest.issuanceModel,
      executionVersion: manifest.executionVersion,
      routePolicyVersion: manifest.routePolicyVersion,
      chainId: manifest.chainId,
      settlementToken: usdc,
      contracts: manifest.contracts,
      deploymentBlock: factoryReceipt.blockNumber,
      anchorHash: factoryReceipt.blockHash,
      codeHashes: {
        factory: await codeHash(factory),
        implementation: await codeHash(implementation),
        executor: await codeHash(executor),
      },
      executorDeployment: {
        deploymentBlock: executorReceipt.blockNumber,
        anchorHash: executorReceipt.blockHash,
        verifier: verifier.address,
      },
    },
  ]);
  async function deploy(name: string, types: string, ...args: unknown[]) {
    const artifact = await bytecode("test/" + name);
    const deployment = await new ContractFactory(["constructor(" + types + ")"], artifact, operator).deploy(...args);
    await deployment.waitForDeployment();
    return deployment.getAddress();
  }
  async function install(address: string, mock: string) {
    const code = await provider.getCode(await deploy("LocalClankerRouteMocks.sol/" + mock, ""));
    await provider.send("anvil_setCode", [address, code]);
  }
  function contract(address: string, ...functions: string[]) {
    return new Contract(
      address,
      functions.map((item) => "function " + item),
      operator,
    );
  }
  const routes = new Contract(
    executor,
    [`function registerRoute(address,address,${ROUTE_TUPLE},uint256,uint256)`],
    verifier,
  );
  const deadline = (await provider.getBlock("latest"))?.timestamp;
  assert.ok(deadline);
  async function register(asset: string, factory: string, input: unknown) {
    const route = parseExecutionRoute(input);
    const tuple = encodeExecutionRoute(route);
    const digest = keccak256(AbiCoder.defaultAbiCoder().encode([ROUTE_TUPLE], [tuple]));
    const tx = await routes.registerRoute(asset, factory, tuple, 0, Number(deadline) + 600);
    const receipt = await tx.wait();
    assert.equal(receipt.status, 1);
    return { asset: asset.toLowerCase(), route, digest, hash: blockHash.parse(tx.hash), issuer: factory.toLowerCase() };
  }

  // The bridged V3 registration uses the onchain registry, not a position
  // supplied by the caller. Deliberately use an ID above JS safe precision.
  const asset = await deploy("ExecutionFixtures.sol/ExecutionTestToken", "string,uint8", "OLD", 18);
  await install(issuer.v3, "RouteV3Registry");
  await install(positions, "RoutePositions");
  await (await contract(issuer.v3, "set(address,uint256)").set(asset, positionId)).wait();
  await (await contract(positions, "set(uint256,address,address,uint24)").set(positionId, asset, weth, 10000)).wait();
  for (const [a, b, fee, tick] of [
    [usdc, weth, 100, 1],
    [weth, asset, 10000, 200],
  ] as const) {
    const pool = await deploy(
      "LocalClankerRouteMocks.sol/RouteV3Pool",
      "address,address,uint24,int24",
      a,
      b,
      fee,
      tick,
    );
    await (await contract(v3, "setPool(address,address,uint24,address)").setPool(a, b, fee, pool)).wait();
  }
  const legacy = await register(asset, issuer.v3, { kind: "v3", tokens: [usdc, weth, asset], fees: [100, 10000] });

  // A real V5 holding with no launch in the Base catalog window must remain
  // addressable for exits after a full prune and rebuild.
  const quote = contract(usdc, "mint(address,uint256)", "approve(address,uint256)");
  await (await contract(router, "setNumerator(uint256)").setNumerator(1)).wait();
  await (await contract(asset, "mint(address,uint256)").mint(router, 5_000_000)).wait();
  await (await quote.mint(operator.address, 5_000_000)).wait();
  await (await quote.approve(factory, 5_000_000)).wait();
  const vaults = new Contract(factory, FEE_VAULT_FACTORY_ABI, operator);
  await (
    await vaults.createPortfolio({
      name: "Historical holding",
      symbol: "OLD",
      metadataURI: "",
      salt: id("holding"),
      assets: [asset],
      amounts: [980_000],
      maxQuote: 1_000_000,
      deadline: deadline + 600,
      fees: { depositRate: 2_000_000, withdrawalRate: 2_000_000, accumulationBps: 7000 },
    })
  ).wait();

  async function registerNative() {
    const token = await deploy(
      "ClankerMocks.sol/ClankerTokenMock",
      "address,string,string,uint256,bool",
      issuer.v5,
      "Token",
      "TEST",
      1,
      false,
    );
    const [currency0, currency1] = BigInt(token) < BigInt(usdc) ? [token, usdc] : [usdc, token];
    const pool = { currency0, currency1, fee: 0, tickSpacing: 200, hooks: hook };
    await (await contract(issuer.v5, `set(address,address,${key})`).set(token, usdc, pool)).wait();
    const setLiquidity = async (amount: number) => {
      await (await contract(manager, `setLiquidity(${key},uint128)`).setLiquidity(pool, amount)).wait();
    };
    await setLiquidity(1);
    const native = await register(token, issuer.v5, { kind: "v4", pools: [pool] });
    await setLiquidity(0);
    return native;
  }
  const native = await registerNative();
  return { sources, legacy, native, executorReceipt, registerNative };
}

type Fixture = Awaited<ReturnType<typeof populate>>;

async function checkViews(fusion: string, fixture: Fixture, hash: string) {
  const db = new Client({ connectionString: fusion });
  try {
    await db.connect();
    const evidence = await db.query(`
      SELECT r.*, l.transaction_hash, m.pool_id, m.tick_spacing, m.registration_event_id, a.collateral, s.start_block
      FROM chain_v1.route_registration r
      JOIN chain_v1.event_log l USING (scope_id,generation_id,stream_id,event_id)
      JOIN chain_v1.source s USING (scope_id,generation_id,stream_id,source_id)
      LEFT JOIN chain_v1.clanker_market m ON m.registration_event_id=r.event_id AND m.executor=r.executor AND m.asset=r.asset
      LEFT JOIN chain_v1.vault_asset a ON a.asset=r.asset
      WHERE l.emitter=r.executor AND l.source_id=r.executor AND s.family='local-executor' AND s.version=1
      ORDER BY l.block_number,l.transaction_index,l.log_index`);
    assert.equal(evidence.rowCount, 2);
    for (const [index, expected] of [fixture.legacy, fixture.native].entries()) {
      const row = evidence.rows[index];
      assert.equal(row.asset, expected.asset);
      assert.equal(row.issuer, expected.issuer);
      assert.equal(row.transaction_hash, expected.hash);
      assert.equal(row.route_digest, expected.digest);
      assert.deepEqual(row.route, expected.route);
      assert.equal(row.position_id, index ? "0" : positionId.toString());
      assert.equal(row.attestation_position_id, "0");
      assert.equal(row.evidence, "calldata-and-state");
      assert.equal(row.binding_hash, hash);
      assert.equal(row.start_block, String(fixture.executorReceipt.blockNumber));
      assert.equal(row.route_policy_version, 1);
    }
    const [legacy, native] = evidence.rows;
    assert.equal(legacy.collateral, "980000");
    assert.equal(legacy.pool_id, null);
    assert.equal(native.tick_spacing, 200);
    assert.equal(native.registration_event_id, native.event_id);
    assert.equal(fixture.native.route.kind, "v4");
    assert.equal(native.pool_id, keccak256(AbiCoder.defaultAbiCoder().encode([key], fixture.native.route.pools)));
    return [legacy.event_id, native.event_id];
  } finally {
    await db.end();
  }
}

test("policy-1 executor registrations survive a pruned loopback fork restart and a clean Ponder rebuild", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "registration-"));
  const stateFile = join(dir, "state.json");
  const fork = await startLoopbackFork({ stateFile });
  const provider = new JsonRpcProvider(fork.rpc, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
  t.after(async () => {
    provider.destroy();
    await fork.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const fixture = await populate(provider);
  const pg = requireOk(await startPostgres());
  t.after(async () => {
    requireOk(await pg.stop());
  });

  async function index(generation: "gregistration" | "gpruned") {
    const current = createPublicClient({ transport: http(fork.rpc), cacheTime: 0 });
    const raw: unknown = await http(fork.rpc)({}).request({ method: "anvil_metadata", params: [] });
    const { instanceId } = z.object({ instanceId: blockHash }).parse(raw);
    const pin = forkPin.parse({
      blockNumber: fork.pin.blockNumber,
      blockHash: fork.pin.blockHash,
      instance: instanceId,
    });
    const head = await current.getBlock();
    const relay = generation === "gpruned" ? await auditRpc(fork.rpc, head) : undefined;
    const ponder = await startPonder(
      fixture.sources,
      relay?.url ?? fork.rpc,
      pg.urls.ponder,
      generation,
      undefined,
      pin,
    );
    try {
      const boundary = await ponder.ready(head.hash);
      requireOk(await pg.publish(boundary));
      const ids = await checkViews(pg.urls.fusion, fixture, head.hash);
      const fusion = startFusion(pg.urls.fusion, ponder.sqlUrl, generation);
      try {
        await fusion.received("caughtUp");
        await fusion.shutdown();
      } finally {
        await fusion.stop();
      }
      if (generation === "gregistration") {
        const snapshot = await provider.send("evm_snapshot", []);
        const orphan = await fixture.registerNative();
        const changed = await current.getBlock();
        await ponder.ready(changed.hash);
        const before = atHead(ponder, changed);
        assert.equal((await before(routeRegistration)).length, 3);
        assert.equal((await before(clankerMarket)).length, 2);
        assert.equal(await provider.send("evm_revert", [snapshot]), true);
        await provider.send("anvil_mine", ["0x" + (changed.number - head.number).toString(16)]);
        const replacement = await current.getBlock();
        assert.equal(replacement.number, changed.number);
        assert.notEqual(replacement.hash, changed.hash);
        await ponder.ready(replacement.hash);
        const after = atHead(ponder, replacement);
        assert.equal((await after(routeRegistration)).length, 2);
        assert.equal((await after(clankerMarket)).length, 1);
        assert.ok(!(await after(eventLog)).some((row) => row.transactionHash === orphan.hash));
        assert.deepEqual(await checkViews(pg.urls.fusion, fixture, head.hash), ids);
      }
      return ids;
    } finally {
      await ponder.stop();
      await relay?.stop();
    }
  }

  const ids = await index("gregistration");
  await provider.send("anvil_mine", ["0x40"]);
  const original = await provider.getBlock("latest");
  assert.ok(original);
  await fork.restart(() => {
    const report = requireOk(trimTraces(stateFile));
    assert.ok(report.transactions > 0);
  });
  const current = createPublicClient({ transport: http(fork.rpc), cacheTime: 0 });
  assert.equal((await current.getBlock()).hash, original.hash);
  assert.deepEqual(await index("gpruned"), ids);
});

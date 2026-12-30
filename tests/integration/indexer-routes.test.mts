import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { none, some, type RouteRequest } from "@fusion/catalog-contracts";
import { getTableConfig } from "drizzle-orm/pg-core";
import { toSnakeCase } from "drizzle-orm/casing";
import { Pool, escapeIdentifier } from "pg";
import { encodeAbiParameters, keccak256, parseAbiParameters, zeroAddress, type Hex } from "viem";
import {
  localVerifier,
  type ForkProfile,
  type VerifierReadiness,
} from "../../packages/catalog-contracts/src/fork-operations.js";
import {
  claimRouteCheck,
  claimRouteInput,
  completeRouteCheck,
  completeRouteInput,
  type CheckTask,
} from "../../packages/indexer/reader/route-store.js";
import { claimResolution, finishResolution, resolveRoutes } from "../../backend/src/indexing/routes/jobs.js";
import { startRouteWorker } from "../../backend/src/indexing/routes/worker.js";
import { routeStatus, selectRoute, updateVerifier } from "../../backend/src/indexing/routes/status.js";
import * as schema from "../../packages/indexer/ponder.schema.js";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { requireOk } from "../../scripts/indexer/local.mjs";

const hex = (n: number, length = 32): Hex => `0x${n.toString(16).padStart(length * 2, "0")}`;
const scope = { scopeId: "dev:fork-1", generationId: "g1" };
const pin = 55_000_000;
const deployment = pin + 1;
const initial = pin + 2;
const token = hex(2, 20),
  executor = hex(3, 20),
  factory = hex(4, 20);
const issuer = "0x9b84fce5dcd9a38d2d01d5d72373f6b6b067c3e1";
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const positionId = (2n ** 256n - 1n).toString();
const quote = { spotUsdc: "0.000000012345", liquidity: "900", buy: "1000000", sale: "995000" };
const request: RouteRequest = { chainId: 31337, factory, executor, token };
const lookup = { status: "retry", reason: "INDEXING" };
const required = { status: "registration_required" };
const facts = {
  kind: "v3",
  token,
  positionId,
  token0: token,
  token1: usdc,
  fee: 500,
  pools: [
    {
      address: hex(6, 20),
      factory: "0x33128a8fc17869897dce68ed026d694621f6fdfd",
      token0: token,
      token1: usdc,
      fee: 500,
      tickSpacing: 10,
    },
  ],
} as const;
function event(block: Hex, tx: Hex, emitter: Hex) {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("string, bytes32, bytes32, address, uint256"), [
      scope.scopeId,
      block,
      tx,
      emitter,
      7n,
    ]),
  );
}
function expectTask<T>(option: { kind: "none" } | { kind: "some"; value: T }): T {
  assert.equal(option.kind, "some");
  return option.value;
}

test("route definitions, reader checks and explicit review stay scoped to canonical evidence", async (t) => {
  const pg = requireOk(await startPostgres());
  const controller = new AbortController();
  const admin = new Pool({ connectionString: pg.urls.migrator });
  const ponder = new Pool({ connectionString: pg.urls.ponder });
  const fusion = { ...scope, pool: new Pool({ connectionString: pg.urls.fusion }), signal: controller.signal };
  const reader = { ...scope, pool: new Pool({ connectionString: pg.urls.chain_reader }), signal: controller.signal };
  t.after(async () => {
    controller.abort();
    await Promise.all([admin.end(), ponder.end(), fusion.pool.end(), reader.pool.end()]);
    requireOk(await pg.stop());
  });
  // Build the same column contract as Ponder without an RPC transport.
  await ponder.query("CREATE SCHEMA ponder_g1");
  for (const table of Object.values(schema)) {
    const { name, columns } = getTableConfig(table);
    const fields = columns.map(
      (c) => escapeIdentifier(toSnakeCase(c.name)) + " " + c.getSQLType() + (c.notNull ? " NOT NULL" : ""),
    );
    await ponder.query(`CREATE TABLE ponder_g1.${escapeIdentifier(name)} (${fields.join(",")})`);
  }
  const ids = [scope.scopeId, scope.generationId];
  await ponder.query(
    `INSERT INTO ponder_g1.source
    VALUES($1,$2,'local',$3,'clanker-vault',5,$3,31337,31337,$5,$5,NULL,$6,'clanker-vault-v5'),
          ($1,$2,'local',$4,'local-executor',1,$4,31337,31337,$5,$5,NULL,$6,'local-executor-v1')`,
    [...ids, factory, executor, deployment, hex(deployment)],
  );
  await ponder.query(
    `INSERT INTO ponder_g1.factory_binding
    (scope_id,generation_id,stream_id,source_id,version,settlement_token,binding_block,binding_hash,executor,
     implementation,factory_code_hash,executor_code_hash,implementation_code_hash,
     route_policy_version,fork_instance,pin_block,pin_hash)
    VALUES ($1,$2,'local',$3,5,$4,$5,$6,$7,$3,$6,$6,$6,1,$8,$9,$10)`,
    [...ids, factory, usdc, deployment, hex(deployment), executor, hex(10), pin, hex(pin)],
  );
  await ponder.query(`INSERT INTO ponder_g1.stream_head VALUES ($1,$2,'local',$3,$4,$5,1)`, [
    ...ids,
    deployment,
    initial,
    hex(initial),
  ]);
  async function checkpoint(height: number, hash: Hex) {
    await ponder.query(`INSERT INTO ponder_g1.checkpoint VALUES ($1,$2,'local',$3,$3,$4,100,NULL,1,'{}')`, [
      ...ids,
      height,
      hash,
    ]);
  }
  await checkpoint(deployment, hex(deployment));
  await checkpoint(initial, hex(initial));
  requireOk(
    await pg.publish({ ...scope, schema: "ponder_g1", throughBlock: BigInt(initial), throughHash: hex(initial) }),
  );
  await admin.query(`CREATE TABLE chain_v1.coverage_fixture AS SELECT * FROM chain_v1.route_coverage;
    CREATE TABLE chain_v1.launch_fixture AS SELECT * FROM chain_v1.route_launch;
    CREATE OR REPLACE VIEW chain_v1.route_launch AS SELECT * FROM chain_v1.launch_fixture;
    CREATE OR REPLACE VIEW chain_v1.route_coverage AS SELECT * FROM chain_v1.coverage_fixture`);
  await admin.query(`INSERT INTO chain_v1.coverage_fixture VALUES ($1,$2,'base',$3,$4,$5,$3,true)`, [
    ...ids,
    pin,
    hex(pin),
    pin - 50,
  ]);
  const fork: ForkProfile = {
    ...scope,
    profile: "dev",
    chainId: 31337,
    runtimeGeneration: "a".repeat(64),
    pinNumber: pin,
    pinHash: hex(pin),
    instanceId: hex(10),
    deploymentHash: hex(deployment),
    factory,
    executor,
    headHash: hex(initial),
  };
  await reader.pool.query(
    `INSERT INTO chain_ops.verified_head
    (scope_id,generation_id,profile,chain_id,runtime_generation,manifest_hash,instance_id,pin_number,pin_hash,
      deployment_hash,factory,executor,block_number,block_hash,block_timestamp,verified_at,expires_at)
    VALUES($1,$2,'dev',31337,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,100,now(),now()+interval '5 minutes')`,
    [
      ...ids,
      fork.runtimeGeneration,
      hex(8),
      fork.instanceId,
      pin,
      hex(pin),
      fork.deploymentHash,
      factory,
      executor,
      initial,
      fork.headHash,
    ],
  );
  const visible = async () =>
    (await fusion.pool.query("SELECT token,registration_required FROM fusion_app.tradable_clanker")).rows;
  const status = () => routeStatus(fusion, request);
  const resolve = async () => requireOk(await resolveRoutes(fusion));
  async function readiness() {
    const now = Date.now();
    const value: VerifierReadiness = {
      binding: {
        fork,
        implementation: "LocalClankerVaultExecution",
        policy: fork.policy ?? 1,
        verifier: localVerifier,
      },
      observedAtMs: now,
      expiresAtMs: now + 30_000,
    };
    requireOk(await updateVerifier(fusion, fork, some(value)));
  }
  async function launch(asset: Hex, height: number, hash: Hex) {
    await admin.query(
      `INSERT INTO chain_v1.launch_fixture
      (scope_id,generation_id,stream_id,event_id,token,issuer,version,position_id,block_number,block_hash,
        transaction_hash,transaction_index,log_index)
      VALUES($1,$2,'base',$3,$4,$5,'v1',$6,$7,$8,$9,1,7)`,
      [...ids, event(hash, hex(12), issuer), asset, issuer, positionId, height, hash, hex(12)],
    );
  }
  async function input() {
    const task = expectTask(requireOk(await claimRouteInput(reader)));
    assert.equal(task.positionId, positionId);
    requireOk(await completeRouteInput(reader, task, { ...facts, pools: [...facts.pools] }));
  }
  const due = async () => expectTask(requireOk(await claimRouteCheck(reader)));
  async function simulate(task: CheckTask) {
    assert.ok(task.readiness);
    requireOk(await completeRouteCheck(reader, task, { kind: "simulated", readiness: task.readiness, ...quote }));
  }
  async function register(asset: Hex, task: CheckTask) {
    const tx = hex(77),
      id = event(hex(task.blockNumber), tx, executor);
    await ponder.query(
      `INSERT INTO ponder_g1.event_log VALUES ($1,$2,'local',$3,$4,$5,$6,100,$7,1,7,$4,
      'RouteRegistered',ARRAY[$7],'0x')`,
      [...ids, id, executor, task.blockNumber, fork.headHash, tx],
    );
    await ponder.query(
      `INSERT INTO ponder_g1.route_registration
      (scope_id,generation_id,stream_id,event_id,executor,asset,factory,verifier,route_policy_version,
       issuer,route_digest,position_id,attestation_position_id,route,evidence,binding_block,binding_hash)
      VALUES($1,$2,'local',$3,$4,$5,$6,$7,1,$8,$9,$10,$10,$11,'calldata-and-state',$12,$13)`,
      [
        ...ids,
        id,
        executor,
        asset,
        factory,
        localVerifier,
        issuer,
        task.digest,
        positionId,
        task.route,
        task.blockNumber,
        fork.headHash,
      ],
    );
  }
  const orphan = async () => ponder.query("DELETE FROM ponder_g1.route_registration;DELETE FROM ponder_g1.event_log");
  await t.test("separate writers, complete miss, partial coverage and no lookup discovery", async () => {
    await assert.rejects(reader.pool.query("SELECT * FROM fusion_app.token_route"), { code: "42501" });
    await assert.rejects(fusion.pool.query("UPDATE chain_ops.route_check SET attempt=1"), { code: "42501" });
    assert.deepEqual(await status(), { status: "unavailable", reason: "NO_LAUNCH" });
    await admin.query("UPDATE chain_v1.coverage_fixture SET complete=false");
    assert.deepEqual(await status(), lookup);
    await admin.query("UPDATE chain_v1.coverage_fixture SET complete=true");
    await launch(token, pin - 1, hex(pin - 1));
    await launch(token, pin - 2, hex(pin - 2));
    assert.deepEqual(await status(), lookup);
    assert.equal((await fusion.pool.query("SELECT 1 FROM fusion_app.resolve_route")).rowCount, 0);
  });
  await readiness();
  await t.test("claim once, recover abandoned lease and fence the old worker", async () => {
    assert.equal(await resolve(), 0);
    const expired = expectTask(requireOk(await claimRouteInput(reader)));
    assert.deepEqual(requireOk(await claimRouteInput(reader)), none());
    await reader.pool.query("UPDATE chain_ops.route_input SET lease_expires_at=now()-interval '1 minute'");
    await input();
    assert.equal((await completeRouteInput(reader, expired, { kind: "unknown", reason: "RPC_FAILURE" })).kind, "error");
    const displaced = expectTask(requireOk(await claimResolution(fusion)));
    await ponder.query("UPDATE ponder_g1.checkpoint SET through_hash=$1 WHERE through_block=$2", [hex(400), initial]);
    await ponder.query("UPDATE ponder_g1.stream_head SET through_hash=$1", [hex(400)]);
    await reader.pool.query("UPDATE chain_ops.verified_head SET block_hash=$1", [hex(400)]);
    assert.deepEqual(await finishResolution(fusion, displaced), { kind: "error", error: { code: "STALE_LEASE" } });
    assert.equal(await resolve(), 0);
    await ponder.query("UPDATE ponder_g1.checkpoint SET through_hash=$1 WHERE through_block=$2", [
      hex(initial),
      initial,
    ]);
    await ponder.query("UPDATE ponder_g1.stream_head SET through_hash=$1", [hex(initial)]);
    await reader.pool.query("UPDATE chain_ops.verified_head SET block_hash=$1", [hex(initial)]);
    await input();
    const old = expectTask(requireOk(await claimResolution(fusion)));
    assert.deepEqual(requireOk(await claimResolution(fusion)), none());
    await fusion.pool.query("UPDATE fusion_app.resolve_route SET lease_expires_at=now()-interval '1 minute'");
    assert.equal(await resolve(), 1);
    assert.deepEqual(await finishResolution(fusion, old), { kind: "error", error: { code: "STALE_LEASE" } });
    assert.equal(await resolve(), 0);
    assert.deepEqual(requireOk(await claimRouteInput(reader)), none());
    assert.deepEqual(await visible(), []);
  });
  const first = await due();
  assert.equal(first.attestationPositionId, positionId);
  await simulate(first);
  assert.deepEqual((await fusion.pool.query("SELECT spot_usdc::text FROM fusion_app.tradable_clanker")).rows, [
    { spot_usdc: quote.spotUsdc },
  ]);
  await t.test("a read cannot register and an explicit fresh review binds the earliest receipt", async () => {
    assert.deepEqual(await visible(), [{ token, registration_required: true }]);
    assert.deepEqual(await status(), required);
    assert.deepEqual(await status(), required);
    assert.deepEqual(requireOk(await claimRouteCheck(reader)), none());
    assert.deepEqual(await selectRoute(fusion, request, async () => ({ kind: "ok", value: first.attempt })), {
      kind: "error",
      error: lookup,
    });
    const selecting = selectRoute(fusion, request);
    for (let i = 0; i < 50; i++) {
      const next = requireOk(await claimRouteCheck(reader));
      if (next.kind === "some") {
        await simulate(next.value);
        break;
      }
      await delay(15);
    }
    const evidence = requireOk(await selecting);
    assert.equal(evidence.digest, first.digest);
    assert.equal(evidence.positionId, positionId);
    assert.equal(evidence.launch.blockNumber, pin - 2);
    assert.equal((await fusion.pool.query("SELECT 1 FROM fusion_app.route_review")).rowCount, 0);
    requireOk(await updateVerifier(fusion, fork, none()));
    assert.deepEqual(await visible(), []);
    assert.deepEqual(await status(), { status: "unavailable", reason: "REGISTRATION_DISABLED" });
    await readiness();
    assert.deepEqual(await status(), required);
  });
  await t.test("a later unknown or failed sale supersedes a pass, expiry hides immediately", async () => {
    const failed = expectTask(requireOk(await claimRouteCheck(reader, token)));
    requireOk(await completeRouteCheck(reader, failed, { kind: "failed", reason: "SALE_FAILED" }));
    assert.deepEqual(await status(), { status: "unavailable", reason: "SALE_FAILED" });
    assert.deepEqual(await visible(), []);
    assert.deepEqual(requireOk(await claimRouteCheck(reader)), none());
    const late = expectTask(requireOk(await claimRouteCheck(reader, token)));
    await reader.pool.query("UPDATE chain_ops.route_check SET lease_expires_at=now()-interval '1 minute'");
    const unknown = await due();
    requireOk(await completeRouteCheck(reader, unknown, { kind: "unknown", reason: "INDEXING" }));
    assert.ok(late.readiness);
    assert.equal(
      (await completeRouteCheck(reader, late, { kind: "simulated", readiness: late.readiness, ...quote })).kind,
      "error",
    );
    assert.deepEqual(await status(), lookup);
    await simulate(expectTask(requireOk(await claimRouteCheck(reader, token))));
    await assert.rejects(
      reader.pool.query("UPDATE chain_ops.route_check SET expires_at=started_at+interval '121 seconds'"),
      { code: "23514" },
    );
    await reader.pool.query(`UPDATE chain_ops.route_check SET started_at=started_at-interval '3 minutes',
      checked_at=checked_at-interval '3 minutes',expires_at=expires_at-interval '3 minutes'`);
    assert.deepEqual(await visible(), []);
    await simulate(await due());
    assert.deepEqual(await status(), required);
    assert.deepEqual(requireOk(await claimRouteInput(reader)), none());
  });
  await t.test("new head skips discovery, registration and its orphan require fresh checks", async () => {
    const next = initial + 1;
    await checkpoint(next, hex(next));
    await ponder.query("UPDATE ponder_g1.stream_head SET through_block=$1,through_hash=$2", [next, hex(next)]);
    await reader.pool.query("UPDATE chain_ops.verified_head SET block_number=$1,block_hash=$2", [next, hex(next)]);
    fork.headHash = hex(next);
    await readiness();
    assert.deepEqual(await visible(), []);
    assert.equal(await resolve(), 0);
    assert.deepEqual(requireOk(await claimRouteInput(reader)), none());
    const current = await due();
    await simulate(current);
    await register(token, current);
    await ponder.query("UPDATE ponder_g1.route_registration SET route_digest=$1", [hex(700)]);
    assert.deepEqual(await status(), lookup);
    assert.deepEqual(requireOk(await claimRouteCheck(reader)), none());
    await ponder.query("UPDATE ponder_g1.route_registration SET route_digest=$1", [current.digest]);
    assert.deepEqual(await visible(), []);
    const registered = await due();
    assert.ok(registered.registration);
    requireOk(
      await completeRouteCheck(reader, registered, { kind: "registered", digest: registered.digest, ...quote }),
    );
    requireOk(await updateVerifier(fusion, fork, none()));
    assert.deepEqual(await visible(), [{ token, registration_required: false }]);
    assert.deepEqual(await status(), { status: "ready", block: next, hash: hex(next) });
    await orphan();
    assert.deepEqual(await visible(), []);
    await readiness();
    assert.equal(await resolve(), 0);
    await simulate(await due());
    assert.deepEqual(await status(), required);
  });
  await t.test(
    "orphaned discovery reopens the job, replaced launch fences work, holdings grant no membership",
    async () => {
      await ponder.query("UPDATE ponder_g1.checkpoint SET through_hash=$1 WHERE through_block=$2", [hex(800), initial]);
      assert.deepEqual(await visible(), []);
      assert.equal(await resolve(), 0);
      await input();
      assert.equal(await resolve(), 1);
      const stale = await due();
      await admin.query("DELETE FROM chain_v1.launch_fixture");
      assert.equal((await completeRouteCheck(reader, stale, { kind: "failed", reason: "SALE_FAILED" })).kind, "error");
      await register(token, stale);
      assert.equal((await fusion.pool.query("SELECT 1 FROM fusion_app.route_registration")).rowCount, 1);
      await launch(token, pin - 99, hex(999));
      assert.deepEqual(await status(), { status: "unavailable", reason: "NO_LAUNCH" });
      assert.deepEqual(await visible(), []);
      assert.equal(await resolve(), 0);
      await launch(token, pin - 1, hex(900));
      assert.equal(await resolve(), 0);
      const reuse = expectTask(requireOk(await claimRouteInput(reader)));
      assert.ok(reuse.registration);
      requireOk(await completeRouteInput(reader, reuse, { kind: "registered", pools: [...facts.pools] }));
      assert.equal(await resolve(), 1);
      const registered = await due();
      requireOk(
        await completeRouteCheck(reader, registered, { kind: "registered", digest: registered.digest, ...quote }),
      );
      assert.deepEqual(await visible(), [{ token, registration_required: false }]);
      await orphan();
      assert.deepEqual(await visible(), []);
      assert.equal(await resolve(), 0);
      const fresh = expectTask(requireOk(await claimRouteInput(reader)));
      assert.equal(fresh.registration, null);
      requireOk(await completeRouteInput(reader, fresh, { kind: "rejected", reason: "UNSUPPORTED_CURRENCY" }));
      assert.equal(await resolve(), 1);
      assert.deepEqual(await status(), { status: "unavailable", reason: "UNSUPPORTED_CURRENCY" });
      assert.equal(await resolve(), 0);
      assert.deepEqual(requireOk(await claimRouteInput(reader)), none());
    },
  );
  await t.test("worker resumes durable inputs after a lost wake, and stops without acquiring a pool slot", async () => {
    const errors: unknown[] = [];
    const worker = startRouteWorker(fusion, pg.urls.fusion, (code) => errors.push(code));
    t.after(() => worker.stop());
    await admin.query("DELETE FROM chain_v1.launch_fixture");
    await launch(token, pin - 3, hex(1000));
    assert.deepEqual(requireOk(await claimRouteInput(reader)), none());
    assert.equal(await resolve(), 0);
    await input();
    // Notification committed before the listener existed.
    requireOk(await worker.reconcile());
    const task = await due();
    assert.equal(task.digest, first.digest);
    await worker.stop();
    assert.deepEqual(await worker.reconcile(), { kind: "error", error: { code: "STOPPED" } });
    assert.deepEqual(errors, []);
  });
  await t.test("a policy 1 ETH rejection cannot suppress fresh policy 2 discovery and verification", async () => {
    const issuer = "0x572e88d3cd7f23e4241eb6cedd96667271bf09a0";
    const hooks = "0x5e320ea6278107968c119942e57d876c5f922acc";
    const key = { currency0: zeroAddress, currency1: token, fee: 0, tickSpacing: 200, hooks } as const;
    const poolId = keccak256(
      encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), [
        zeroAddress,
        token,
        0,
        200,
        hooks,
      ]),
    );
    await admin.query("DELETE FROM chain_v1.launch_fixture");
    await admin.query(
      `INSERT INTO chain_v1.launch_fixture
      (scope_id,generation_id,stream_id,event_id,token,issuer,version,paired,pool_id,block_number,block_hash,
        transaction_hash,transaction_index,log_index)
      VALUES($1,$2,'base',$3,$4,$5,'v5',$6,$7,$8,$9,$10,1,7)`,
      [...ids, event(hex(1010), hex(12), issuer), token, issuer, zeroAddress, poolId, pin - 4, hex(1010), hex(12)],
    );
    assert.equal(await resolve(), 0);
    const prior = expectTask(requireOk(await claimRouteInput(reader)));
    assert.equal(prior.fork.policy, undefined);
    requireOk(await completeRouteInput(reader, prior, { kind: "rejected", reason: "UNSUPPORTED_CURRENCY" }));
    assert.equal(await resolve(), 1);
    assert.deepEqual(await status(), { status: "unavailable", reason: "UNSUPPORTED_CURRENCY" });

    // Change only the binding to isolate the policy part of the evidence key.
    await ponder.query("UPDATE ponder_g1.factory_binding SET route_policy_version=2");
    fork.policy = 2;
    await readiness();
    await admin.query("UPDATE chain_v1.launch_fixture SET pool_id=NULL");
    assert.equal(await resolve(), 0);
    assert.deepEqual(await status(), lookup);
    assert.deepEqual(requireOk(await claimRouteInput(reader)), none());
    await admin.query("UPDATE chain_v1.launch_fixture SET pool_id=$1", [poolId]);
    assert.equal(await resolve(), 0);
    assert.deepEqual(await status(), lookup);
    const fresh = expectTask(requireOk(await claimRouteInput(reader)));
    assert.notEqual(fresh.id, prior.id);
    assert.equal(fresh.fork.policy, 2);
    requireOk(await completeRouteInput(reader, fresh, { kind: "v5", token, issuer, poolId, key }));
    assert.equal(await resolve(), 1);
    assert.deepEqual(await visible(), []);
    const check = await due();
    assert.equal(check.fork.policy, 2);
    assert.equal(check.poolRefs[1], poolId);
    await simulate(check);
    assert.deepEqual(await status(), required);
    assert.deepEqual(await visible(), [{ token, registration_required: true }]);
  });
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { build } from "esbuild";
import { Client } from "pg";
import { loadApplicationSettings } from "../../backend/src/indexing/config.js";
import { decodeRuntime, publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { requireOk, until } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { createChainTables } from "../helpers/indexer-tables.mjs";

const hex = (value: number, length = 32) => "0x" + value.toString(16).padStart(length * 2, "0");
const contracts = { factory: hex(1, 20), executor: hex(2, 20), implementation: hex(3, 20) };
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const runtime = requireOk(
  publicRuntime(
    { chainId: 8453, blockNumber: 6, blockHash: hex(6) },
    {
      schemaVersion: 1,
      issuanceModel: "clanker-vault",
      executionVersion: 5,
      routePolicyVersion: 1,
      chainId: 31337,
      settlementToken: usdc,
      contracts,
      preview: hex(4, 20),
      deploymentBlock: 7,
    },
  ),
);
const common = {
  CHAIN_SCOPE_ID: "dev:fork",
  INDEX_GENERATION_ID: "g1",
  DATABASE_URL: "postgresql://fusion:unused@127.0.0.1:1/test",
  PONDER_SQL_URL: "http://127.0.0.1:1/sql",
  EXPECTED_CHAIN_ID: "31337",
  FUSION_RUNTIME: JSON.stringify(runtime),
  FUSION_INSTANCE_ID: hex(80),
  FUSION_MANIFEST_HASH: hex(90),
  FUSION_DEPLOYMENT_HASH: hex(7),
  FUSION_IDENTITY_DIRECTORY: "/tmp",
  CATALOG_HOST: "127.0.0.1",
  CATALOG_PORT: "3001",
  CATALOG_SHUTDOWN_TIMEOUT_MS: "3000",
};
const dev = {
  APP_ENV: "dev",
  PUBLIC_APP_ORIGIN: "http://127.0.0.1:3000",
  BACKEND_AUTH_MODE: "token",
  BACKEND_SERVICE_TOKEN: "fixture-".repeat(5),
};

async function directory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "fusion-index-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("application settings reject cross-role inputs and reload only a complete stage allowlist", async (t) => {
  const valid = { ...common, ...dev };
  requireOk(await loadApplicationSettings(valid));
  for (const patch of [
    { EXPECTED_CHAIN_ID: "8453" },
    { CHAIN_READER_RPC_URL: "secret" },
    { FUSION_LOCAL_ROUTE_REGISTRATION: "1" },
    { WALLET_RPC_URL: "secret" },
    { PGHOST: "localhost" },
    { RPC_URL: "secret" },
    { STAGE_DEPLOYMENT_IDS_FILE: "/tmp/secret" },
    { FUSION_RUNTIME: JSON.stringify({ ...runtime, generation: "a".repeat(64) }) },
    { DATABASE_URL: common.DATABASE_URL.replace("fusion", "chain_reader") },
    { FUSION_INSTANCE_ID: hex(0) },
  ]) {
    const parsed = await loadApplicationSettings({ ...valid, ...patch });
    assert.equal(parsed.kind, "error");
    assert.doesNotMatch(JSON.stringify(parsed), /secret/);
  }
  const path = join(await directory(t), "deployments");
  const stage = {
    ...common,
    APP_ENV: "stage",
    PUBLIC_APP_ORIGIN: "https://preview.example.com",
    BACKEND_AUTH_MODE: "oidc",
    VERCEL_OWNER_ID: "team_example",
    VERCEL_PROJECT_ID: "prj_example",
    STAGE_DEPLOYMENT_IDS_FILE: path,
  };
  assert.equal((await loadApplicationSettings(stage)).kind, "error");
  await writeFile(path, "dpl_first\n");
  const settings = requireOk(await loadApplicationSettings(stage));
  assert.equal(settings.http.APP_ENV, "stage");
  await writeFile(path, "dpl_bad,untrusted\n");
  assert.equal((await settings.reloadPreview()).kind, "error");
  assert.deepEqual(settings.http.STAGE_DEPLOYMENT_IDS, ["dpl_first"]);
  await writeFile(path, "dpl_first,dpl_next\n");
  requireOk(await settings.reloadPreview());
  assert.deepEqual(settings.http.STAGE_DEPLOYMENT_IDS, ["dpl_first", "dpl_next"]);
});

test("bundled direct API reconciles a quiet deployment without RPC and closes on conflicting evidence", async (t) => {
  const root = await directory(t);
  const entry = join(root, "server.cjs");
  await build({
    entryPoints: ["backend/src/indexing/main.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    outfile: entry,
  });
  const db = requireOk(await startPostgres());
  const ponder = new Client({ connectionString: db.urls.ponder });
  const reader = new Client({ connectionString: db.urls.chain_reader });
  t.after(async () => {
    await Promise.all([ponder.end(), reader.end()]);
    requireOk(await db.stop());
  });
  await Promise.all([ponder.connect(), reader.connect()]);
  await createChainTables(ponder, "ponder_g1");
  const scope = [common.CHAIN_SCOPE_ID, common.INDEX_GENERATION_ID];
  const counts = { [contracts.factory]: 0, [contracts.executor]: 0 };
  await ponder.query(
    `INSERT INTO ponder_g1.source
    VALUES($1,$2,'local',$3,'clanker-vault',5,$3,31337,31337,7,7,NULL,$5,'clanker-vault-v5'),
          ($1,$2,'local',$4,'local-executor',1,$4,31337,31337,7,7,NULL,$5,'local-executor-v1')`,
    [...scope, contracts.factory, contracts.executor, hex(7)],
  );
  await ponder.query(
    `INSERT INTO ponder_g1.factory_binding
    (scope_id,generation_id,stream_id,source_id,version,settlement_token,binding_block,binding_hash,executor,
      implementation,factory_code_hash,executor_code_hash,implementation_code_hash,
      route_policy_version,fork_instance,pin_block,pin_hash)
    VALUES ($1,$2,'local',$3,5,$4,7,$5,$6,$7,$5,$5,$5,1,$8,6,$9)`,
    [
      ...scope,
      contracts.factory,
      usdc,
      hex(7),
      contracts.executor,
      contracts.implementation,
      common.FUSION_INSTANCE_ID,
      hex(6),
    ],
  );
  await ponder.query("INSERT INTO ponder_g1.stream_head VALUES ($1,$2,'local',7,7,$3,1)", [...scope, hex(7)]);
  await ponder.query("INSERT INTO ponder_g1.checkpoint VALUES ($1,$2,'local',7,7,$3,100,NULL,0,$4)", [
    ...scope,
    hex(7),
    counts,
  ]);
  requireOk(
    await db.publish({
      scopeId: scope[0],
      generationId: scope[1],
      schema: "ponder_g1",
      throughBlock: 7n,
      throughHash: hex(7),
    }),
  );

  // Serve the Ponder SQL and SSE wire contracts, without accepting any arbitrary SQL or write request.
  const boundary = {
    scope_id: scope[0],
    generation_id: scope[1],
    stream_id: "local",
    from_block: "7",
    through_block: "7",
    through_hash: hex(7),
  };
  let streams = 0;
  const checkpointGate = Promise.withResolvers<void>();
  const transport = createServer((req, res) => {
    assert.equal(req.method, "GET");
    if (req.url?.startsWith("/sql/live?")) {
      streams++;
      res.on("close", () => streams--);
      res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      return;
    }
    assert.ok(req.url && req.url.startsWith("/sql/db?sql="));
    const checkpoint = decodeURIComponent(req.url).includes("checkpoint");
    const send = () =>
      res.end(
        JSON.stringify({
          rows: [
            checkpoint
              ? { ...boundary, through_timestamp: "100", previous_hash: null, log_count: 0, source_counts: counts }
              : { ...boundary, revision: "1" },
          ],
        }),
      );
    if (checkpoint) checkpointGate.promise.then(send).catch((error: unknown) => assert.fail(String(error)));
    else send();
  }).listen(0, "127.0.0.1");
  await once(transport, "listening");
  t.after(() => {
    transport.close();
    transport.closeAllConnections();
  });
  const sql = transport.address();
  assert.ok(sql && typeof sql !== "string");
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  listener.close();
  await once(listener, "close");

  const child = spawn(process.execPath, [entry], {
    env: {
      ...common,
      ...dev,
      CATALOG_PORT: String(address.port),
      DATABASE_URL: db.urls.fusion,
      FUSION_IDENTITY_DIRECTORY: root,
      PONDER_SQL_URL: "http://127.0.0.1:" + sql.port + "/sql",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  });
  let log = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data: Buffer) => {
      log += data.toString();
    });
  await until("startup", () => log.includes("fusion.listening") || child.exitCode !== null, 5000);
  assert.equal(child.exitCode, null, log);
  const headers = { authorization: "Bearer " + dev.BACKEND_SERVICE_TOKEN };
  const base = "http://127.0.0.1:" + address.port + "/api/v1/";
  const get = (path: string) => fetch(base + path, { headers });
  assert.equal((await fetch(base + "health")).status, 401);
  assert.equal((await (await get("runtime")).json()).code, "FORK_UNAVAILABLE");
  await until("SSE connected", () => streams === 1, 5000);
  await reader.query(
    `INSERT INTO chain_ops.verified_head
    (scope_id,generation_id,profile,chain_id,runtime_generation,manifest_hash,instance_id,pin_number,pin_hash,
      deployment_hash,factory,executor,block_number,block_hash,block_timestamp,verified_at,expires_at)
    VALUES($1,$2,'dev',31337,$3,$4,$5,6,$6,$7,$8,$9,7,$7,100,now(),now()+interval '30 seconds')`,
    [
      ...scope,
      runtime.generation,
      common.FUSION_MANIFEST_HASH,
      common.FUSION_INSTANCE_ID,
      hex(6),
      hex(7),
      contracts.factory,
      contracts.executor,
    ],
  );
  const catchingUp = await (await get("runtime")).json();
  assert.equal(catchingUp.code, "INDEXING");
  assert.equal(catchingUp.coverage.scheduled.kind, "none");
  checkpointGate.resolve();
  await until(
    "cursor commit",
    async () => {
      const response = await get("runtime");
      if (response.ok) return true;
      assert.equal((await response.json()).code, "INDEXING");
      return false;
    },
    5000,
  );
  const published = await (await get("runtime")).json();
  assert.deepEqual(requireOk(decodeRuntime(published)), runtime);
  assert.equal(published.capabilities.routeRegistration, false);
  assert.doesNotMatch(JSON.stringify(published), /postgres:|fixture-|instanceId|manifestHash/);
  const health = await (await get("health")).json();
  assert.equal(health.status, "ok");
  assert.equal(health.coverage.scheduled.value.throughBlock, 7);
  assert.equal(health.coverage.base.kind, "none");
  assert.deepEqual(health.routes, { status: "unavailable", code: "COVERAGE_GAP" });
  assert.equal("routes" in published, false);
  assert.deepEqual(health.jobs, { oldestPendingBlock: { kind: "none" }, failures: 0 });
  const selection = { factory: contracts.factory, executor: contracts.executor, token: hex(123, 20), chainId: 31337 };
  const post = (operation: string, body: unknown) =>
    fetch(base + "assets/route-" + operation, {
      method: "POST",
      headers: { ...headers, origin: dev.PUBLIC_APP_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.deepEqual(await (await post("check", { ...selection, readOnly: true })).json(), {
    status: "retry",
    reason: "INDEXING",
  });
  assert.equal((await post("register", selection)).status, 404);
  assert.equal((await get("health")).status, 200);

  await reader.query("UPDATE chain_ops.verified_head SET block_number=8,block_hash=$1", [hex(8)]);
  assert.equal((await (await get("health")).json()).code, "INDEXING");
  await reader.query("UPDATE chain_ops.verified_head SET block_number=7,block_hash=$1", [hex(8)]);
  assert.equal((await (await get("health")).json()).code, "FORK_UNAVAILABLE");
  await reader.query("UPDATE chain_ops.verified_head SET block_hash=$1,instance_id=$2", [hex(7), hex(81)]);
  assert.equal((await get("runtime")).status, 503);
  await reader.query(
    `UPDATE chain_ops.verified_head SET instance_id=$1,verified_at=now()-interval '31 seconds',
       expires_at=now()-interval '1 second'`,
    [common.FUSION_INSTANCE_ID],
  );
  assert.equal((await get("health")).status, 503);
  await reader.query("UPDATE chain_ops.verified_head SET verified_at=now(),expires_at=now()+interval '30 seconds'");
  assert.equal((await get("runtime")).status, 200);
  assert.doesNotMatch(log, /postgresql:|fixture-/);
  child.kill("SIGTERM");
  await until("shutdown", () => child.exitCode !== null, 5000);
  await exited;
  assert.equal(child.exitCode, 0, log);
  await until("SSE shutdown", () => streams === 0, 2000);
});

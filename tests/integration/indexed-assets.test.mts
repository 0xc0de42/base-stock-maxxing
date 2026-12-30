import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  assetDestinationQuery,
  decodeAssetLoadHttpResponse,
  decodeAssetLoadHttpResponseV2,
  decodeCatalogResponse,
  none,
  some,
  type AssetLoadQuery,
  type AssetRow,
} from "@fusion/catalog-contracts";
import { Client, Pool } from "pg";
import { indexedAssets } from "../../backend/src/indexing/assets.js";
import { transaction } from "../../backend/src/indexing/database.js";
import type { IndexedContext } from "../../backend/src/indexing/features.js";
import { routeProgress } from "../../backend/src/indexing/launches.js";
import { scheduleRoutes } from "../../backend/src/indexing/routes/jobs.js";
import { updateVerifier } from "../../backend/src/indexing/routes/status.js";
import { localVerifier } from "../../packages/catalog-contracts/src/fork-operations.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { requireOk } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { createChainTables } from "../helpers/indexer-tables.mjs";
import { silentLogger } from "../helpers/log.mts";
import reference from "../unit/baseline/reference.json" with { type: "json" };

const hex = (n: number, bytes = 32): `0x${string}` => `0x${n.toString(16).padStart(bytes * 2, "0")}`;
const token = (n: number) => hex(10000 + n, 20);
const factory = hex(1, 20),
  executor = hex(2, 20),
  issuer = hex(3, 20);
const scope = { deploymentId: factory, chainId: 8453 };
const stocks = assetDestinationQuery(scope, "stocks");
const clanker = assetDestinationQuery(scope, "clanker");
const mixed: AssetLoadQuery = { ...clanker, filters: { sources: ["clanker", "stocks"], search: "" } };
const listing = reference.evidence.stocks.rows;
const apple = listing.find((entry) => entry.symbol === "AAPLc");
assert.ok(apple);
const overlap = apple.address;
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

async function fixture(t: TestContext) {
  const pg = requireOk(await startPostgres({ sizeMb: 1024 }));
  const admin = new Client({ connectionString: pg.urls.migrator });
  const ponder = new Client({ connectionString: pg.urls.ponder });
  const reader = new Client({ connectionString: pg.urls.chain_reader });
  const pool = new Pool({ connectionString: pg.urls.fusion, statement_timeout: 5000 });
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await Promise.all([admin.end(), ponder.end(), reader.end(), pool.end()]);
    requireOk(await pg.stop());
  });
  await Promise.all([admin.connect(), ponder.connect(), reader.connect()]);
  await createChainTables(ponder, "ponder_g1");
  const identity = { scopeId: "dev:assets", generationId: "g1" };
  const ids = [identity.scopeId, identity.generationId];
  const runtime = requireOk(
    publicRuntime(
      { chainId: 8453, blockNumber: 500, blockHash: hex(500) },
      {
        schemaVersion: 1,
        issuanceModel: "clanker-vault",
        executionVersion: 5,
        routePolicyVersion: 1,
        chainId: 31337,
        settlementToken: usdc,
        contracts: { factory, executor, implementation: hex(4, 20) },
        preview: hex(5, 20),
        deploymentBlock: 501,
      },
    ),
  );
  const ctx: IndexedContext = {
    runtime,
    store: { ...identity, pool, signal: controller.signal },
    manifestHash: hex(8),
    blockNumber: 501,
    blockHash: hex(501),
    blockTimestamp: 1000,
    fork: {
      ...identity,
      factory,
      executor,
      chainId: 31337,
      profile: "dev",
      pinNumber: 500,
      pinHash: hex(500),
      instanceId: hex(10),
      deploymentHash: hex(501),
      headHash: hex(501),
      runtimeGeneration: runtime.generation,
    },
  };
  await ponder.query(
    `INSERT INTO ponder_g1.source
    VALUES($1,$2,'local',$3,'clanker-vault',5,$3,31337,31337,501,501,NULL,$5,'clanker-vault-v5'),
          ($1,$2,'local',$4,'local-executor',1,$4,31337,31337,501,501,NULL,$5,'local-executor-v1')`,
    [...ids, factory, executor, ctx.blockHash],
  );
  await ponder.query(
    `INSERT INTO ponder_g1.factory_binding
    (scope_id,generation_id,stream_id,source_id,version,settlement_token,binding_block,binding_hash,executor,
     implementation,factory_code_hash,executor_code_hash,implementation_code_hash,
     route_policy_version,fork_instance,pin_block,pin_hash)
    VALUES ($1,$2,'local',$3,5,$4,501,$5,$6,$7,$5,$5,$5,1,$8,500,$9)`,
    [...ids, factory, usdc, ctx.blockHash, executor, hex(4, 20), ctx.fork.instanceId, ctx.fork.pinHash],
  );
  await ponder.query("INSERT INTO ponder_g1.stream_head VALUES ($1,$2,'local',501,501,$3,1)", [...ids, ctx.blockHash]);
  await ponder.query("INSERT INTO ponder_g1.checkpoint VALUES ($1,$2,'local',501,501,$3,1000,NULL,0,$4)", [
    ...ids,
    ctx.blockHash,
    { [factory]: 0, [executor]: 0 },
  ]);
  requireOk(await pg.publish({ ...identity, schema: "ponder_g1", throughBlock: 501n, throughHash: ctx.blockHash }));
  // Substitute only the upstream historical publication. Real production views
  // enforce registration, expiry, canonicality and eligibility on every read.
  await admin.query(`
    CREATE UNLOGGED TABLE chain_v1.coverage_fixture AS SELECT * FROM chain_v1.route_coverage;
    CREATE UNLOGGED TABLE chain_v1.launch_fixture AS SELECT * FROM chain_v1.route_launch;
    CREATE UNLOGGED TABLE chain_v1.metadata_fixture AS SELECT * FROM chain_v1.launch_metadata;
    CREATE OR REPLACE VIEW chain_v1.route_launch AS SELECT * FROM chain_v1.launch_fixture;
    CREATE OR REPLACE VIEW chain_v1.route_coverage AS SELECT * FROM chain_v1.coverage_fixture;
    CREATE OR REPLACE VIEW chain_v1.launch_metadata AS SELECT * FROM chain_v1.metadata_fixture`);
  await admin.query("INSERT INTO chain_v1.coverage_fixture VALUES ($1,$2,'base',500,$3,100,500,true)", [
    ...ids,
    ctx.fork.pinHash,
  ]);
  await reader.query(
    `INSERT INTO chain_ops.verified_head
    (scope_id,generation_id,profile,chain_id,runtime_generation,manifest_hash,instance_id,pin_number,pin_hash,
      deployment_hash,factory,executor,block_number,block_hash,block_timestamp,verified_at,expires_at)
    VALUES($1,$2,'dev',31337,$3,$4,$5,500,$6,$7,$8,$9,501,$7,1000,now(),now()+interval '5 minutes')`,
    [
      ...ids,
      runtime.generation,
      ctx.manifestHash,
      ctx.fork.instanceId,
      ctx.fork.pinHash,
      ctx.blockHash,
      factory,
      executor,
    ],
  );
  await pool.query(
    `INSERT INTO fusion_app.consumer_cursor
    (scope_id,generation_id,stream_id,consumer,through_block,through_hash,reconciled_at)
    VALUES ($1,$2,'local','fusion',501,$3,now())`,
    [...ids, ctx.blockHash],
  );
  await reader.query(
    `INSERT INTO chain_ops.asset_observation
    (scope_id,generation_id,runtime_generation,manifest_hash,block_number,block_timestamp,block_hash,
     asset,source,method,argument,measured_at,raw_value)
     SELECT $1,$2,$3,$4,501,1000,$5,address,$6,'assetKind',address,now(),CASE WHEN purchase='unverified' THEN 1 ELSE 0 END
     FROM jsonb_to_recordset($7::jsonb) AS x(address text,purchase text)`,
    [...ids, runtime.generation, ctx.manifestHash, ctx.blockHash, executor, JSON.stringify(listing)],
  );
  async function ready() {
    const now = Date.now();
    requireOk(
      await updateVerifier(
        ctx.store,
        ctx.fork,
        some({
          binding: { fork: ctx.fork, implementation: "LocalClankerVaultExecution", policy: 1, verifier: localVerifier },
          observedAtMs: now,
          expiresAtMs: now + 30000,
        }),
      ),
    );
  }

  async function insert(first: number, last: number) {
    await admin.query(
      `INSERT INTO chain_v1.launch_fixture
      (scope_id,generation_id,stream_id,event_id,token,issuer,version,paired,block_number,block_hash,transaction_hash,transaction_index,log_index)
      SELECT $1,$2,'base','0x'||lpad(to_hex(i),64,'0'),
        CASE WHEN i=4 THEN $3 ELSE '0x'||lpad(to_hex(10000+i),40,'0') END,$4,'v4',$5,499,$6,$7,i/2,i
      FROM generate_series($8::int,$9::int) i`,
      [...ids, overlap, issuer, usdc, hex(499), hex(120), first, last],
    );
    await admin.query(
      `INSERT INTO chain_v1.metadata_fixture
      SELECT scope_id,generation_id,stream_id,event_id,token,
        CASE log_index WHEN 1 THEN 'Äß_%''cat' WHEN 2 THEN repeat('x',257) WHEN 4 THEN 'Rejected' ELSE 'Token '||log_index END,
        CASE WHEN log_index=2 THEN NULL ELSE 'T'||log_index END,'USDC',999
      FROM chain_v1.launch_fixture WHERE log_index BETWEEN $1 AND $2`,
      [first, last],
    );
  }
  async function routes() {
    await ready();
    const client = await pool.connect();
    try {
      await scheduleRoutes(client, ctx.store, 512);
    } finally {
      client.release();
    }
    await pool.query(
      `UPDATE fusion_app.resolve_route SET state='completed',discovery_number=501,discovery_hash=$1
      WHERE token<>$2`,
      [ctx.blockHash, token(3)],
    );
    await pool.query(`INSERT INTO fusion_app.token_route
      SELECT id,revision,issuer,'{"kind":"v4"}',event_id,0,ARRAY['market'],'discovery',501,discovery_hash
      FROM fusion_app.resolve_route WHERE state='completed'`);
    await reader.query(
      `INSERT INTO chain_ops.route_check
      (job_id,revision,route_digest,block_number,block_hash,attempt,started_at,checked_at,expires_at,status,reason,buy,sale,liquidity)
      SELECT id,revision,route_digest,501,block_hash,1,now(),now(),
        CASE WHEN token<>$1 THEN now()+interval '115 seconds' END,
        CASE WHEN token=$1 THEN 'failed' ELSE 'simulated' END, CASE WHEN token=$1 THEN 'SALE_FAILED' END,
        CASE WHEN token<>$1 THEN 1 END,CASE WHEN token<>$1 THEN 1 END,CASE WHEN token<>$1 THEN 1 END
      FROM chain_ops.saved_route`,
      [overlap],
    );
  }

  const assets = indexedAssets(silentLogger);
  const post = (input: unknown, operation: "load" | "trending" = "load") =>
    assets(ctx, operation, new Request("http://fixture.invalid/", { method: "POST", body: JSON.stringify(input) }));
  const load = async (input: unknown) => {
    const response = await post(input);
    return requireOk(decodeAssetLoadHttpResponseV2({ status: response.status, body: await response.json() }));
  };
  const query = async (query: AssetLoadQuery) => {
    const result = await load({ version: 2, kind: "query", query });
    assert.equal(result.status, 200);
    assert.equal(result.body.kind, "query");
    return result.body.snapshot;
  };
  const get = async (params: Record<string, string>) => {
    const response = await assets(
      ctx,
      "catalog",
      new Request("http://fixture.invalid/?" + new URLSearchParams(params)),
    );
    return requireOk(decodeCatalogResponse({ status: response.status, body: await response.json() }));
  };
  return { ctx, pool, admin, reader, post, load, query, get, insert, ready, routes };
}

const id = (row: AssetRow) => row.identity.address.toLowerCase();

test("indexed catalog serves only current route checks while preserving independent stock inventory", async (t) => {
  const { ctx, pool, admin, reader, load, query, get, post, insert, routes, ready } = await fixture(t);
  const status = async () => requireOk(await transaction(ctx.store, (db) => routeProgress(ctx, db)));
  await t.test("a complete empty hour retains all 136 stocks, disabled rows, totals and ordering", async () => {
    assert.deepEqual((await query(clanker)).total, some(0));
    const initial = await query(stocks);
    assert.deepEqual(initial.total, some(136));
    assert.equal(initial.nextCursor.kind, "some");
    const next = await load({
      version: 2,
      kind: "continue",
      query: stocks,
      snapshotId: initial.snapshotId,
      cursor: initial.nextCursor.value,
      count: 2,
    });
    assert.equal(next.status, 200);
    assert.equal(next.body.kind, "continue");
    const pages = [...initial.pages, ...next.body.snapshot.pages];
    assert.deepEqual(
      pages.map((page) => page.rows.length),
      [50, 50, 36],
    );
    assert.deepEqual(
      pages
        .flatMap((page) => page.rows)
        .map((row) => ({
          address: id(row),
          symbol: row.metadata.symbol,
          purchase: row.capabilities.status === "unavailable" ? row.capabilities.reason : row.capabilities.status,
        })),
      listing,
    );
    const mixedPage = await query(mixed);
    assert.deepEqual(mixedPage.total, some(136));
    const disabled = listing.at(-1);
    assert.ok(disabled);
    assert.equal(
      (await query({ ...stocks, filters: { ...stocks.filters, search: disabled.symbol } })).pages[0].rows.at(-1)
        ?.capabilities.status,
      "unavailable",
    );
    const stale = {
      version: 2,
      kind: "continue",
      query: stocks,
      snapshotId: initial.snapshotId,
      cursor: initial.nextCursor.value,
      count: 1,
    };
    await reader.query("UPDATE chain_ops.asset_observation SET raw_value=NULL,failure='REVERTED' WHERE asset=$1", [
      overlap,
    ]);
    assert.equal((await load(stale)).status, 409);
    const changed = await query({ ...stocks, filters: { ...stocks.filters, search: overlap } });
    assert.equal(changed.pages[0].rows[0].capabilities.status, "unavailable");
    assert.equal(changed.sources[0].status, "stale");
    await reader.query("UPDATE chain_ops.asset_observation SET raw_value=1,failure=NULL WHERE asset=$1", [overlap]);
    assert.equal((await query(stocks)).sources[0].status, "healthy");
  });
  await insert(1, 162);
  await routes();
  await t.test("failed and pending checks cannot appear through any query or suppress a stock", async () => {
    assert.deepEqual(await status(), {
      fromBlock: 100,
      throughBlock: 500,
      indexed: 162,
      resolved: 161,
      tradable: 160,
      pending: 1,
      complete: false,
    });
    const page = await query(clanker);
    assert.deepEqual(page.total, none());
    assert.deepEqual(page.pages[0].rows.slice(0, 3).map(id), [token(162), token(161), token(160)]);
    for (const search of [token(3), overlap, "Rejected", "outside"]) {
      assert.deepEqual((await query({ ...clanker, filters: { ...clanker.filters, search } })).pages[0].rows, []);
    }
    for (const search of [" äß ", "%", "_", "'", "äß", "CAT"]) {
      assert.deepEqual((await query({ ...clanker, filters: { ...clanker.filters, search } })).pages[0].rows.map(id), [
        token(1),
      ]);
    }
    const lookup = await load({
      version: 2,
      kind: "lookup",
      scope,
      addresses: [overlap, token(3), token(2), token(999)],
    });
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.kind, "lookup");
    assert.deepEqual(lookup.body.rows.map(id), [overlap, token(2)]);
    assert.deepEqual(lookup.body.rows[0].provenance, ["stocks"]);
    assert.equal(lookup.body.rows[1].metadata.name, token(2));
    assert.equal(lookup.body.rows[1].pairType, "USDC");
    assert.deepEqual(
      lookup.body.launchHints?.map((h) => h.token),
      [token(2)],
    );
    assert.equal((await pool.query("SELECT 1 FROM fusion_app.resolve_route")).rowCount, 162);
    const partial = await get({ sources: "clanker", q: "Äß" });
    assert.equal(partial.status, 200);
    assert.equal(partial.body.page.coverage, "partial");
    assert.equal(partial.body.page.rows[0].identity.address, token(1));
    const refresh = await load({ version: 2, kind: "refresh", query: clanker, anchors: [token(3), token(1)] });
    assert.equal(refresh.status, 200);
    assert.equal(refresh.body.kind, "refresh");
    assert.equal(refresh.body.snapshot.pages[0].index, 3);
    const bootstrap = await load({ version: 2, kind: "bootstrap", scope });
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.body.kind, "bootstrap");
    assert.equal(bootstrap.body.destinations.clanker.status, "ready");
    const trending = assetDestinationQuery(scope, "trending");
    const response = await post({ kind: "initial", query: trending }, "trending");
    const legacy = requireOk(decodeAssetLoadHttpResponse({ status: response.status, body: await response.json() }));
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.pages[0].rows[0].identity.address, token(162));
    assert.deepEqual(legacy.body.total, none());
    assert.equal(legacy.body.nextCursor.kind, "some");
    const original = await post({ kind: "initial", query: clanker });
    const v1 = requireOk(decodeAssetLoadHttpResponse({ status: original.status, body: await original.json() }));
    assert.equal(v1.status, 200);
    assert.deepEqual(v1.body.pages[0].rows.map(id), page.pages[0].rows.map(id));
    requireOk(await updateVerifier(ctx.store, ctx.fork, none()));
    assert.equal(
      (
        await post(
          { kind: "continue", snapshotId: legacy.body.snapshotId, cursor: legacy.body.nextCursor.value },
          "trending",
        )
      ).status,
      409,
    );
    assert.equal((await query(clanker)).pages[0].rows.length, 0);
    assert.equal(
      (
        await load({
          version: 2,
          kind: "check",
          query: clanker,
          snapshotId: page.snapshotId,
          dataRevision: page.dataRevision,
          orderRevision: page.orderRevision,
          addresses: [token(162)],
        })
      ).status,
      409,
    );
    await ready();
    await pool.query(
      `UPDATE fusion_app.resolve_route SET state='rejected',failure_code='UNSUPPORTED_POOL',
      discovery_number=501,discovery_hash=$1 WHERE token=$2`,
      [ctx.blockHash, token(3)],
    );
    assert.deepEqual((await query(clanker)).total, some(160));
    assert.deepEqual((await query(mixed)).total, some(296));
  });
  await t.test("mixed offsets, disabled rows, readiness, expiry and cursor revision checks", async () => {
    const page = await query(mixed);
    assert.equal(page.nextCursor.kind, "some");
    const request = {
      version: 2,
      kind: "continue",
      query: mixed,
      snapshotId: page.snapshotId,
      cursor: page.nextCursor.value,
      count: 3,
    };
    const next = await load(request);
    assert.equal(next.status, 200);
    assert.equal(next.body.kind, "continue");
    const rows = [...page.pages, ...next.body.snapshot.pages].flatMap((page) => page.rows);
    assert.equal(new Set(rows.map(id)).size, 200);
    assert.equal(id(rows[159]), token(1));
    assert.equal(rows[160].classification, "stock-token");
    assert.equal(rows[199].capabilities.status, "unverified");
    const legacy = await get({ limit: "10" });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.page.nextCursor.kind, "some");
    await reader.query(
      `UPDATE chain_ops.route_check SET started_at=now()-interval '121 seconds',
      checked_at=now()-interval '120 seconds', expires_at=now()-interval '1 second' WHERE route_digest=$1`,
      [hex(1)],
    );
    assert.equal((await load(request)).status, 409);
    assert.equal((await get({ limit: "10", cursor: legacy.body.page.nextCursor.value })).status, 409);
    assert.equal(
      (await query({ ...clanker, filters: { ...clanker.filters, search: token(1) } })).pages[0].rows.length,
      0,
    );
    await admin.query("UPDATE chain_v1.coverage_fixture SET complete=false");
    assert.deepEqual((await query(mixed)).total, none());
    await admin.query("DELETE FROM chain_v1.coverage_fixture");
    const partial = await query(mixed);
    assert.equal(partial.sources.find((source) => source.source === "clanker")?.status, "unavailable");
    assert.ok(partial.pages[0].rows.every((row) => row.classification === "stock-token"));
    await admin.query("INSERT INTO chain_v1.coverage_fixture VALUES ($1,$2,'base',500,$3,100,500,true)", [
      ctx.store.scopeId,
      ctx.store.generationId,
      ctx.fork.pinHash,
    ]);
  });
  await t.test("100,000 historical launches are filtered before ranking or paging", async () => {
    await insert(163, 100000);
    await admin.query(
      "CREATE INDEX ON chain_v1.launch_fixture(token);CREATE INDEX ON chain_v1.metadata_fixture(token);ANALYZE chain_v1.launch_fixture; ANALYZE chain_v1.metadata_fixture",
    );
    await reader.query("UPDATE chain_ops.verified_head SET verified_at=now(),expires_at=now()+interval '5 minutes'");
    await ready();
    const start = performance.now();
    const result = await query({ ...clanker, sort: "name" });
    t.diagnostic("100k launches, first page " + Math.round(performance.now() - start) + " ms");
    assert.equal(result.pages[0].rows.length, 50);
    assert.ok(result.pages[0].rows.every((row) => BigInt(row.identity.address) <= BigInt(token(162))));
  });
});

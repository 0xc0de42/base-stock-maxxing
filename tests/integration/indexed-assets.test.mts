import { refreshStocks } from "../../packages/indexer/reader/stock-check.js";
import { nextRegistration, reserveRegistration } from "../../backend/src/indexing/routes/registration.js";
import pins from "../../backend/src/catalog/cstockPools.json" with { type: "json" };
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
import type { CatalogContext } from "../../backend/src/indexing/features.js";
import { routeProgress } from "../../backend/src/indexing/launches.js";
import { scheduleRoutes } from "../../backend/src/indexing/routes/jobs.js";
import { updateVerifier } from "../../backend/src/indexing/routes/status.js";
import { localVerifier } from "../../packages/catalog-contracts/src/fork-operations.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { requireOk, until } from "../../scripts/indexer/local.mjs";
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

async function fixture(t: TestContext, profile: "dev" | "stage" = "dev") {
  const pg = requireOk(await startPostgres({ sizeMb: 1024 }));
  const admin = new Client({ connectionString: pg.urls.migrator });
  const ponder = new Client({ connectionString: pg.urls.ponder });
  const reader = new Client({ connectionString: pg.urls.chain_reader });
  const pool = new Pool({ connectionString: pg.urls.fusion, statement_timeout: 5000 });
  const catalogPool = new Pool({ connectionString: pg.urls.fusion, statement_timeout: 5000, max: 3 });
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await Promise.all([admin.end(), ponder.end(), reader.end(), pool.end(), catalogPool.end()]);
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
        routePolicyVersion: 2,
        chainId: 31337,
        settlementToken: usdc,
        contracts: { factory, executor, implementation: hex(4, 20) },
        preview: hex(5, 20),
        deploymentBlock: 501,
      },
    ),
  );
  const ctx: CatalogContext = {
    runtime,
    store: { ...identity, pool, signal: controller.signal },
    catalog: { ...identity, pool: catalogPool, signal: controller.signal },
    manifestHash: hex(8),
    blockNumber: 501,
    blockHash: hex(501),
    blockTimestamp: 1000,
    fork: {
      ...identity,
      factory,
      executor,
      chainId: 31337,
      profile,
      policy: 2,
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
    VALUES ($1,$2,'local',$3,5,$4,501,$5,$6,$7,$5,$5,$5,2,$8,500,$9)`,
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
    VALUES($1,$2,$10,31337,$3,$4,$5,500,$6,$7,$8,$9,501,$7,1000,now(),now()+interval '5 minutes')`,
    [
      ...ids,
      runtime.generation,
      ctx.manifestHash,
      ctx.fork.instanceId,
      ctx.fork.pinHash,
      ctx.blockHash,
      factory,
      executor,
      profile,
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
  await reader.query(
    `INSERT INTO chain_ops.stock_check
  (scope_id,generation_id,runtime_generation,manifest_hash,block_number,block_hash,executor,asset,pool,outcome,cost,proceeds,spot)
  SELECT $1,$2,$3,$4,501,$5,$6,lower(address),lower(pool),'ready',1000200,999800,123
  FROM jsonb_to_recordset($7::jsonb) AS x(address text,pool text)`,
    [...ids, runtime.generation, ctx.manifestHash, ctx.blockHash, executor, JSON.stringify(pins.pools)],
  );
  async function ready(nonce = 7) {
    const now = Date.now();
    requireOk(
      await updateVerifier(
        ctx.store,
        ctx.fork,
        some({
          binding: { fork: ctx.fork, implementation: "LocalClankerVaultExecution", policy: 2, verifier: localVerifier },
          nonce,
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
  async function routes(simulated = false) {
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
    const path = (asset: string) => `jsonb_build_object('kind','v4','pools',jsonb_build_array(jsonb_build_object(
      'currency0',least(${asset},'${usdc}'),'currency1',greatest(${asset},'${usdc}'),
      'fee',0,'tickSpacing',60,'hooks','${issuer}')))`;
    await pool.query(`INSERT INTO fusion_app.token_route
      SELECT id,revision,issuer,${path("token")},event_id,0,ARRAY['market'],'discovery',501,discovery_hash
      FROM fusion_app.resolve_route WHERE state='completed'`);
    if (!simulated) {
      await ponder.query(
        `INSERT INTO ponder_g1.event_log
      SELECT $1,$2,'local','0x'||lpad(to_hex(i+5000),64,'0'),$3,501,$4,1000,$5,1,i,$3,
      'RouteRegistered',ARRAY[$5::text],'0x' FROM generate_series(1,162) i WHERE i NOT IN (3,4)`,
        [...ids, executor, ctx.blockHash, hex(77)],
      );
      await ponder.query(
        `INSERT INTO ponder_g1.route_registration
      (scope_id,generation_id,stream_id,event_id,executor,asset,factory,verifier,route_policy_version,
       issuer,route_digest,position_id,attestation_position_id,route,evidence,binding_block,binding_hash)
      SELECT $1,$2,'local','0x'||lpad(to_hex(i+5000),64,'0'),$3,'0x'||lpad(to_hex(10000+i),40,'0'),$4,$5,2,$6,
      '0x'||lpad(to_hex(i),64,'0'),0,NULL,${path("'0x'||lpad(to_hex(10000+i),40,'0')")},'state',501,$7
      FROM generate_series(1,162) i WHERE i NOT IN (3,4)`,
        [...ids, executor, factory, localVerifier, issuer, ctx.blockHash],
      );
    }
    await reader.query(
      `INSERT INTO chain_ops.route_check
      (job_id,revision,route_digest,block_number,block_hash,attempt,started_at,checked_at,expires_at,status,reason,buy,sale,liquidity,spot_usdc,registration_id,token_decimals)
      SELECT id,revision,route_digest,501,block_hash,1,now(),now(),
        CASE WHEN token<>$1 THEN now()+interval '115 seconds' END,
        CASE WHEN token=$1 THEN 'failed' WHEN registration_id IS NULL THEN 'simulated' ELSE 'registered' END, CASE WHEN token=$1 THEN 'SALE_FAILED' END,
        CASE WHEN token<>$1 THEN 1 END,CASE WHEN token<>$1 THEN 1 END,CASE WHEN token<>$1 THEN 1 END,
        CASE WHEN token=$2 THEN 0.000000012345 END,registration_id,18
      FROM chain_ops.saved_route`,
      [overlap, token(2)],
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
  const rank = (tokens: unknown[]) =>
    reader.query(
      `INSERT INTO chain_ops.clanker_trending(scope_id,generation_id,tokens) VALUES ($1,$2,$3)
       ON CONFLICT(scope_id,generation_id) DO UPDATE SET tokens=excluded.tokens,fetched_at=now()`,
      [...ids, JSON.stringify(tokens)],
    );
  return { ctx, pool, catalogPool, admin, reader, assets, post, load, query, get, insert, ready, routes, rank };
}

const id = (row: AssetRow) => row.identity.address.toLowerCase();
const status = (row: AssetRow) => row.capabilities.status;
const ranked = (i: number) => ({ address: token(i), symbol: "FEED" + i, name: "Feed " + i });

test("indexed catalog lists every launch, admits only current route checks and keeps stocks independent", async (t) => {
  const { ctx, pool, admin, reader, load, query, get, post, insert, routes, ready } = await fixture(t);
  const progress = async () => requireOk(await transaction(ctx.store, (db) => routeProgress(ctx, db)));
  await t.test("only stocks with current two-way checks survive before pagination and search", async () => {
    assert.deepEqual((await query(clanker)).total, some(0));
    const initial = await query(stocks);
    assert.deepEqual(initial.total, some(41));
    assert.equal(initial.nextCursor.kind, "none");
    assert.deepEqual(
      initial.pages[0].rows.map(id).sort(),
      listing
        .filter((row) => row.purchase === "unverified")
        .map((row) => row.address)
        .sort(),
    );
    assert(initial.pages[0].rows.every((row) => row.capabilities.status === "verified"));
    assert.deepEqual((await query(mixed)).total, some(41));
    const disabled = listing.at(-1);
    assert.ok(disabled);
    for (const search of [disabled.symbol, disabled.address])
      assert.equal((await query({ ...stocks, filters: { ...stocks.filters, search } })).pages[0].rows.length, 0);
    await reader.query("UPDATE chain_ops.stock_check SET outcome='sale_failed',proceeds=0 WHERE asset=$1", [overlap]);
    assert.deepEqual((await query(stocks)).total, some(40));
    await reader.query(
      "UPDATE chain_ops.stock_check SET outcome='ready',proceeds=1,checked_at=now()-interval '121 seconds' WHERE asset=$1",
      [overlap],
    );
    assert.deepEqual((await query(stocks)).total, none());
    await reader.query("UPDATE chain_ops.stock_check SET checked_at=now() WHERE asset=$1", [overlap]);
    await reader.query("UPDATE chain_ops.asset_observation SET raw_value=NULL,failure='REVERTED' WHERE asset=$1", [
      overlap,
    ]);

    const changed = await query({ ...stocks, filters: { ...stocks.filters, search: overlap } });
    assert.equal(changed.pages[0].rows.length, 0);
    assert.equal(changed.sources[0].status, "stale");
    await reader.query("UPDATE chain_ops.asset_observation SET raw_value=1,failure=NULL WHERE asset=$1", [overlap]);
    assert.equal((await query(stocks)).sources[0].status, "healthy");
  });
  await insert(1, 162);
  await routes();
  await t.test("failed and pending checks are listed as unavailable and cannot suppress a stock", async () => {
    assert.deepEqual(await progress(), {
      fromBlock: 100,
      throughBlock: 500,
      indexed: 162,
      resolved: 161,
      tradable: 160,
      pending: 1,
      complete: false,
    });
    const page = await query(clanker);
    // The listing is complete although one check is still pending.
    assert.deepEqual(page.total, some(162));
    assert.equal(page.sources[0].enumeration, "complete");
    assert.equal(page.sources[0].refresh, "refreshing");
    assert.deepEqual(page.pages[0].rows.slice(0, 3).map(id), [token(162), token(161), token(160)]);
    const find = async (search: string) =>
      (await query({ ...clanker, filters: { ...clanker.filters, search } })).pages[0].rows;
    for (const [search, address] of [
      [token(3), token(3)],
      [overlap, overlap],
      ["Rejected", overlap],
    ]) {
      const rows = await find(search);
      assert.deepEqual(rows.map(id), [address]);
      assert.deepEqual(rows[0].capabilities, {
        status: "unavailable",
        deploymentId: factory,
        reason: "route-unavailable",
      });
      assert.equal(rows[0].valuation.primary.status, "unavailable");
    }
    assert.deepEqual(await find("outside"), []);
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
    assert.deepEqual(lookup.body.rows.map(id), [overlap, token(3), token(2)]);
    // The failed launch adds its provenance without replacing the stock's own checks.
    assert.deepEqual(lookup.body.rows[0].provenance, ["stocks", "clanker"]);
    assert.equal(lookup.body.rows[0].classification, "stock-token");
    assert.deepEqual(lookup.body.rows.map(status), ["verified", "unavailable", "verified"]);
    assert.equal(lookup.body.rows[2].metadata.name, token(2));
    assert.equal(lookup.body.rows[2].pairType, "USDC");
    const unit = lookup.body.rows[2].valuation.primary;
    assert.equal(unit.status, "available");
    assert.equal(unit.value.amount, "0.000000012345");
    assert.equal(unit.value.currency, "USDC");
    assert.deepEqual(unit.context.block, { kind: "some", value: { number: "501", hash: ctx.blockHash } });
    assert.equal(page.pages[0].rows[0].valuation.primary.status, "unavailable");
    assert.deepEqual(
      lookup.body.launchHints?.map((h) => h.token),
      [token(2)],
    );
    assert.equal((await pool.query("SELECT 1 FROM fusion_app.resolve_route")).rowCount, 162);
    const partial = await get({ sources: "clanker", q: "Äß" });
    assert.equal(partial.status, 200);
    assert.equal(partial.body.page.coverage, "partial");
    assert.equal(partial.body.page.rows[0].identity.address, token(1));
    // The standalone contract cannot mark a row unavailable, so it omits them.
    const hidden = await get({ sources: "clanker", q: token(3) });
    assert.equal(hidden.status, 200);
    assert.deepEqual(hidden.body.page.rows, []);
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
    assert.deepEqual(legacy.body.total, some(202));
    assert.equal(legacy.body.nextCursor.kind, "some");
    const original = await post({ kind: "initial", query: clanker });
    const v1 = requireOk(decodeAssetLoadHttpResponse({ status: original.status, body: await original.json() }));
    assert.equal(v1.status, 200);
    assert.deepEqual(v1.body.pages[0].rows.map(id), page.pages[0].rows.map(id));
    requireOk(await updateVerifier(ctx.store, ctx.fork, none()));
    assert.equal((await query(clanker)).pages[0].rows.length, 50);
    await ready();
    await pool.query(
      `UPDATE fusion_app.resolve_route SET state='rejected',failure_code='UNSUPPORTED_POOL',
      discovery_number=501,discovery_hash=$1 WHERE token=$2`,
      [ctx.blockHash, token(3)],
    );
    const checked = await query(clanker);
    assert.deepEqual(checked.total, some(162));
    assert.equal(checked.sources[0].refresh, "idle");
    assert.deepEqual((await query(mixed)).total, some(202));
    const settled = await get({ sources: "clanker", q: "Äß" });
    assert.equal(settled.status, 200);
    assert.equal(settled.body.page.coverage, "complete");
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
    assert.equal(id(rows[161]), token(1));
    assert.deepEqual(rows.filter((row) => status(row) !== "verified").map(id), [token(3)]);
    assert.equal(rows[162].classification, "stock-token");
    assert.equal(rows[199].capabilities.status, "verified");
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
    assert.deepEqual(
      (await query({ ...clanker, filters: { ...clanker.filters, search: token(1) } })).pages[0].rows.map(status),
      ["unavailable"],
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
  await t.test("up to 100,000 launches are listed without promoting an unchecked one", async () => {
    await admin.query(
      "CREATE INDEX ON chain_v1.launch_fixture(token);CREATE INDEX ON chain_v1.metadata_fixture(token)",
    );
    let from = 163;
    // A one-week window holds a few thousand launches. The larger size is a stress case.
    for (const size of [5000, 100000]) {
      await insert(from, size);
      from = size + 1;
      await admin.query("ANALYZE chain_v1.launch_fixture; ANALYZE chain_v1.metadata_fixture");
      await reader.query("UPDATE chain_ops.verified_head SET verified_at=now(),expires_at=now()+interval '5 minutes'");
      await ready();
      const start = performance.now();
      const result = await query({ ...clanker, sort: "name" });
      t.diagnostic(size + " launches, first page " + Math.round(performance.now() - start) + " ms");
      assert.equal(result.nextCursor.kind, "some");
      const nextStart = performance.now();
      const next = await load({ version: 2, kind: "continue", query: { ...clanker, sort: "name" },
        snapshotId: result.snapshotId, cursor: result.nextCursor.value, count: 3 });
      assert.equal(next.status, 200);
      assert.equal(next.body.kind, "continue");
      assert.equal(next.body.snapshot.pages.length, 3);
      t.diagnostic(size + " launches, next 150 rows " + Math.round(performance.now() - nextStart) + " ms");
      assert.equal(result.pages[0].rows.length, 50);
      assert.deepEqual(result.total, some(size));
      const known = result.pages[0].rows.filter((row) => BigInt(row.identity.address) <= BigInt(token(162)));
      assert.ok(result.pages[0].rows.filter((row) => status(row) === "verified").every((row) => known.includes(row)));
      assert.ok(known.some((row) => status(row) === "verified"));
    }
  });
});

test("a bootstrap replies while catalog connections are busy and hydrates after its request closes", async (t) => {
  const { ctx, catalogPool, assets, load, query, insert, routes } = await fixture(t);
  await insert(1, 6);
  await routes();
  const held = await Promise.all([1, 2, 3].map(() => catalogPool.connect()));
  let reads = 0;
  catalogPool.on("acquire", () => reads++);
  const closed = new AbortController();
  const listed = query(clanker);
  let response: Response;
  try {
    response = await assets(
      { ...ctx, store: { ...ctx.store, signal: closed.signal } },
      "load",
      new Request("http://fixture.invalid/", {
        method: "POST",
        body: JSON.stringify({ version: 2, kind: "bootstrap", scope }),
      }),
    );
    // The listener aborts the request's signal as soon as the response closes.
    closed.abort();
  } finally {
    for (const client of held) client.release();
  }
  const initial = requireOk(decodeAssetLoadHttpResponseV2({ status: response.status, body: await response.json() }));
  assert.equal(initial.status, 200);
  assert.equal(initial.body.kind, "bootstrap");
  assert.equal(initial.body.destinations.clanker.status, "pending");
  assert.equal(initial.body.hydration.kind, "some");
  assert.deepEqual((await listed).total, some(6));
  assert.equal(reads, 3, "The query and the bootstrap share one read of each source");

  const { token } = initial.body.hydration.value;
  const statuses: string[] = [];
  await until(
    "hydration",
    async () => {
      const next = await load({ version: 2, kind: "hydrate", scope, token });
      assert.equal(next.status, 200);
      assert.equal(next.body.kind, "hydrate");
      if (next.body.hydration.kind === "some") return false;
      const { clanker, stocks, trending } = next.body.destinations;
      statuses.push(clanker.status, stocks.status, trending.status);
      return true;
    },
    10_000,
  );
  assert.deepEqual(statuses, ["ready", "ready", "ready"]);
});

test("the stored ranking lists tokens outside the launch window without making them selectable", async (t) => {
  const { ctx, pool, reader, load, query, get, post, insert, routes, rank } = await fixture(t);
  await insert(1, 6);
  await routes();
  const trending = assetDestinationQuery(scope, "trending");
  const clankers = (rows: AssetRow[]) => rows.filter((row) => row.provenance.includes("clanker"));
  const requests = t.mock.method(globalThis, "fetch", async () => Response.json({}));

  // 900 and 901 have no indexed launch. 3 is pending. 5 and 1 pass.
  const market = { priceUsd: "0.0001234", marketCapUsd: "200", volume24hUsd: "0", change24h: "-1.25",
    image: "https://example.org/token.png", admin: token(789) };
  await rank([{ ...ranked(900), market }, { ...ranked(5), market }, ranked(3), ranked(901), ranked(1)]);
  const snapshot = await query(trending);
  const { rows } = snapshot.pages[0];
  assert.deepEqual(clankers(rows).map(id), [token(900), token(5), token(3), token(901), token(1), token(6), token(2), overlap]);
  assert.equal(new Set(rows.map(id)).size, rows.length);
  assert.deepEqual(
    rows.slice(0, 5).map(id),
    [token(900), token(5), token(3), token(901), token(1)],
  );
  assert.deepEqual(
    clankers(rows).filter((row) => status(row) === "verified").map(id),
    [token(5), token(1), token(6), token(2), overlap],
  );
  for (const row of rows.slice(0, 2)) {
    assert.deepEqual(row.metadata.image, some(market.image));
    assert.deepEqual(row.metadata.creator, some({ address: market.admin, role: "admin" }));
    const price = row.valuation.primary;
    assert.equal(price.status, "available");
    assert.equal(price.value.amount, market.priceUsd);
    assert.equal(price.value.currency, "USD");
    assert.equal(row.returns["24h"].status, "available");
    assert.equal(row.returns["24h"].value.amount, market.change24h);
    assert.equal(row.volume24h.status, "available");
    assert.equal(row.volume24h.value.amount, "0");
    assert.equal(row.supplyValue.status, "available");
    assert.equal(row.supplyValue.value.amount, "200");
  }
  assert.equal(rows[0].capabilities.status, "unavailable");
  const picked = rows.find((row) => id(row) === token(5))?.capabilities;
  assert.equal(picked?.status, "verified");
  assert.equal(picked.tokenDecimals, 18);
  assert.deepEqual(picked.clankerRoute, { kind: "v4", pools: [
    { currency0: token(5), currency1: usdc, fee: 0, tickSpacing: 60, hooks: issuer },
  ] });
  const labels = new Map(rows.map((row) => [id(row), row.metadata]));
  assert.equal(labels.get(token(900))?.symbol, "FEED900");
  assert.equal(labels.get(token(900))?.name, "Feed 900");
  // Indexed launches never take a provider label.
  assert.equal(labels.get(token(5))?.symbol, "T5");
  assert.equal(labels.get(token(2))?.symbol, token(2));

  const response = await post({ kind: "initial", query: trending }, "trending");
  const legacy = requireOk(decodeAssetLoadHttpResponse({ status: response.status, body: await response.json() }));
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.body.pages[0].rows.map(id), rows.map(id));

  const listed = await query(clanker);
  assert.deepEqual(listed.total, some(8));
  assert.deepEqual(listed.pages[0].rows.map(id), [token(6), token(5), overlap, token(3), token(2), token(1), token(900), token(901)]);
  const lookup = await load({ version: 2, kind: "lookup", scope, addresses: [token(900), token(5)] });
  assert.equal(lookup.status, 200);
  assert.equal(lookup.body.kind, "lookup");
  assert.deepEqual(lookup.body.rows.map(status), ["unavailable", "verified"]);
  assert.deepEqual(lookup.body.launchHints?.map((hint) => hint.token), [token(5)]);
  const verified = await get({ sources: "clanker", sort: "provider-ranking" });
  assert.equal(verified.status, 200);
  assert.deepEqual(verified.body.page.rows.slice(0, 2).map(row => row.identity.address), [token(5), token(1)]);
  const standalone = await get({ sources: "clanker", q: token(900) });
  assert.equal(standalone.status, 200);
  assert.deepEqual(standalone.body.page.rows, []);

  // A new ranking offers an update. It does not expire the rows being read.
  await rank([ranked(1), ranked(902)]);
  const check = await load({
    version: 2,
    kind: "check",
    query: trending,
    snapshotId: snapshot.snapshotId,
    dataRevision: snapshot.dataRevision,
    orderRevision: snapshot.orderRevision,
    addresses: rows.map(id),
  });
  assert.equal(check.status, 200);
  assert.equal(check.body.kind, "check");
  assert.equal(check.body.status, "replacement");
  assert.deepEqual(clankers((await query(trending)).pages[0].rows).slice(0, 2).map(id), [token(1), token(902)]);

  // An expired sample adds nothing. An unreadable one also leaves the total unknown.
  await reader.query("UPDATE chain_ops.clanker_trending SET fetched_at=now()-interval '6 minutes'");
  assert.deepEqual((await query(clanker)).total, some(6));
  await rank([{ address: "invalid" }]);
  const unreadable = await query(clanker);
  assert.deepEqual(unreadable.total, none());
  assert.equal(unreadable.pages[0].rows.length, 6);

  assert.equal(requests.mock.callCount(), 0);
  for (const table of ["registration_queue", "registration_request"])
    assert.equal((await pool.query("SELECT 1 FROM fusion_app." + table)).rowCount, 0, ctx.store.scopeId);
});

test("staging queues fresh ranked paths only on its own fork and needs an explicit budget", async (t) => {
  const { ctx, admin, pool, insert, routes, rank } = await fixture(t, "stage");
  await insert(1, 6);
  await rank([ranked(5), ranked(1)]);
  await routes(true);
  assert.equal((await pool.query("SELECT token FROM fusion_app.resolve_route ORDER BY id LIMIT 1")).rows[0].token, token(5));
  assert.deepEqual(requireOk(await nextRegistration(ctx)), none());
  await admin.query(
    "INSERT INTO fusion_app.registration_control SELECT scope_id,generation_id,instance_id,deployment_hash,executor,policy_version,1,1 FROM fusion_app.route_execution",
  );
  const next = requireOk(await nextRegistration(ctx));
  assert.equal(next.kind, "some");
  assert.equal(next.value.token, token(5));
  assert.equal(requireOk(await reserveRegistration(ctx, next.value, Date.now() + 10000)), true);
  assert.deepEqual(requireOk(await nextRegistration(ctx)), none());
});

test("local registration requires current ranked or operator evidence and a bounded exclusive reservation", async (t) => {
  const { ctx, admin, pool, reader, insert, routes, query, ready, rank } = await fixture(t);
  await insert(1, 6);
  await routes(true);
  // A passing simulation is not a registration. Every row stays unavailable.
  const simulated = (await query(clanker)).pages[0].rows;
  assert.equal(simulated.length, 6);
  assert.ok(simulated.every((row) => status(row) === "unavailable"));
  await rank([5, 1, 3, 900].map(ranked));
  assert.equal((await pool.query("SELECT * FROM fusion_app.trending_disposition")).rowCount, 4);
  assert.deepEqual(requireOk(await nextRegistration(ctx)), none());
  assert.equal((await pool.query("SELECT * FROM fusion_app.registration_queue")).rowCount, 2);
  await admin.query(
    "INSERT INTO fusion_app.registration_control SELECT scope_id,generation_id,instance_id,deployment_hash,executor,policy_version,1,1 FROM fusion_app.route_execution",
  );
  const first = requireOk(await nextRegistration(ctx));
  assert.equal(first.kind, "some");
  assert.equal(first.value.token, token(5));
  await reader.query("UPDATE chain_ops.clanker_trending SET fetched_at=now()-interval '6 minutes'");
  assert.equal(requireOk(await reserveRegistration(ctx, first.value, Date.now() + 10000)), false);
  assert.deepEqual(requireOk(await nextRegistration(ctx)), none());
  await admin.query(
    "INSERT INTO fusion_app.registration_request SELECT scope_id,generation_id,instance_id,deployment_hash,executor,policy_version,token,route_digest FROM fusion_app.checked_route WHERE token=$1",
    [token(2)],
  );
  const explicit = requireOk(await nextRegistration(ctx));
  assert.equal(explicit.kind, "some");
  assert.equal(explicit.value.token, token(2));
  for (const profile of ["stage", "demo"] as const)
    assert.deepEqual(requireOk(await nextRegistration({ ...ctx, fork: { ...ctx.fork, profile } })), none());
  await rank([1, 5].map(ranked));
  const attempts = await Promise.all([
    reserveRegistration(ctx, explicit.value, Date.now() + 10000),
    reserveRegistration(ctx, explicit.value, Date.now() + 10000),
  ]);
  assert.equal(attempts.filter((result) => result.kind === "ok" && result.value).length, 1);
  assert.deepEqual(requireOk(await nextRegistration(ctx)), none());
  // A restart between the SQL reservation and the launcher call leaves no
  // journal. Neither elapsed time nor an advanced nonce permits a retry.
  await admin.query("UPDATE fusion_app.registration_queue SET attempt_deadline=now()-interval '1 ms' WHERE state='submitted'");
  assert.deepEqual(requireOk(await nextRegistration(ctx)), none());
  requireOk(await updateVerifier(ctx.store, ctx.fork, none()));
  assert.deepEqual(requireOk(await nextRegistration(ctx)), none());
  await ready(8);
  assert.deepEqual(requireOk(await nextRegistration(ctx)), none());
  await ready(7);
  const resumed = { ...ctx, store: { ...ctx.store, signal: new AbortController().signal } };
  assert.deepEqual(requireOk(await nextRegistration(resumed)), explicit);
  assert.equal(requireOk(await reserveRegistration(resumed, explicit.value, Date.now() + 10000)), true);
  await admin.query("UPDATE fusion_app.registration_queue SET state='confirming',attempt_deadline=now()-interval '1 second' WHERE state='submitted'");
  await ready(7);
  assert.deepEqual(requireOk(await nextRegistration(resumed)), none());
  await admin.query("UPDATE fusion_app.registration_queue SET state='ready' WHERE state='confirming'");
  assert.deepEqual(requireOk(await nextRegistration(ctx)), none());
});

test("a timed-out stock probe replaces the expired pass only at the same verified head", async (t) => {
  const { ctx, reader, query } = await fixture(t);
  const config = {
    ...ctx.store,
    runtimeGeneration: ctx.runtime.generation,
    manifestHash: ctx.manifestHash,
    rpcUrl: "http://127.0.0.1:8545",
  };
  await reader.query("UPDATE chain_ops.stock_check SET checked_at=now()-interval '121 seconds' WHERE asset=$1", [
    overlap,
  ]);
  const timeout = async () => {
    throw new Error("timeout");
  };
  assert(await refreshStocks(config, reader, ctx.store.signal, timeout));
  const check = await reader.query("SELECT outcome,proceeds FROM chain_ops.stock_check WHERE asset=$1", [overlap]);
  assert.deepEqual(check.rows, [{ outcome: "rpc_failure", proceeds: null }]);
  assert.deepEqual((await query(stocks)).total, none());
  await reader.query("UPDATE chain_ops.stock_check SET checked_at=now()-interval '121 seconds' WHERE asset=$1", [
    overlap,
  ]);
  await refreshStocks(config, reader, ctx.store.signal, async () => {
    await reader.query("UPDATE chain_ops.verified_head SET invalidated=true");
    return timeout();
  });
  assert.equal(
    (
      await reader.query(
        "SELECT 1 FROM chain_ops.stock_check WHERE asset=$1 AND checked_at>now()-interval '120 seconds'",
        [overlap],
      )
    ).rowCount,
    0,
  );
});

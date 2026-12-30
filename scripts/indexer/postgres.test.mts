import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import type { Result } from "@fusion/catalog-contracts";
import { toSnakeCase } from "drizzle-orm/casing";
import { getTableConfig } from "drizzle-orm/pg-core";
import { Client, escapeIdentifier } from "pg";
import { migrateConsumer, type ChainPublication } from "../../packages/indexer/db/migrate.js";
import * as onchain from "../../packages/indexer/ponder.schema.js";
import { startPostgres } from "./postgres.mjs";

function requireOk<T, E>(result: Result<T, E>): T {
  if (result.kind === "error") assert.fail(JSON.stringify(result.error));
  return result.value;
}

const hash = `0x${"ab".repeat(32)}`;
const vault = `0x${"12".repeat(20)}`;
const factory = `0x${"34".repeat(20)}`;
const published: ChainPublication = {
  scopeId: "dev:fork-1",
  generationId: "gen-1",
  schema: "ponder_g1",
  throughBlock: 7n,
  throughHash: hash,
};

// Synthetic relations exercise PostgreSQL grants before indexing a chain.
// Derive the physical columns from the same onchain declarations as Ponder.
async function candidate(ponder: Client, target: ChainPublication) {
  const schema = escapeIdentifier(target.schema);
  await ponder.query(`CREATE SCHEMA ${schema}`);
  for (const table of Object.values(onchain)) {
    const { columns, name } = getTableConfig(table);
    const fields = columns.map(
      (column) =>
        `${escapeIdentifier(toSnakeCase(column.name))} ${column.getSQLType()}${column.notNull ? " NOT NULL" : ""}`,
    );
    await ponder.query(`CREATE TABLE ${schema}.${escapeIdentifier(name)} (${fields.join(", ")})`);
  }
  const values = [target.scopeId, target.generationId, target.throughBlock, target.throughHash];
  await ponder.query(
    `INSERT INTO ${schema}.stream_head
    VALUES ($1, $2, 'local', 1, $3, $4, 1),
           ('unrelated', $2, 'local', 1, $3, $4, 1),
           ($1, 'other', 'local', 1, $3, $4, 1),
           ($1, $2, 'base', 1, $3, $4, 1)`,
    values,
  );
  await ponder.query(
    `INSERT INTO ${schema}.checkpoint
    VALUES ($1, $2, 'local', 1, $3, $4, 100, NULL, 1, '{"factory": 1}')`,
    values,
  );
  await ponder.query(
    `INSERT INTO ${schema}.event_log
    VALUES ($1, $2, 'local', $5, 'factory', $3, $4, 100, $5, 1, 0, $6, 'PortfolioCreated', ARRAY[$5], '0x')`,
    [...values, hash, factory],
  );
  await ponder.query(
    `INSERT INTO ${schema}.portfolio
    VALUES ($1, $2, 'local', $3, 'factory', $4, $4, $3, $5, $6, 98000000000000000000, 100000000, 'Stock Basket', 'STOK', $7, true)`,
    [target.scopeId, target.generationId, vault, factory, hash, `0x${"de".repeat(32)}`, target.throughBlock],
  );
  await ponder.query(`ALTER TABLE ${schema}.stream_head ADD COLUMN private_note text`);
}

async function denied(client: Client, sql: string) {
  await assert.rejects(client.query(sql), { code: "42501" }, sql);
}

function docker(...args: string[]): string {
  return execFileSync("docker", ["--host=unix:///var/run/docker.sock", ...args], { encoding: "utf8" }).trim();
}

test("PostgreSQL 16 bootstrap, migration, publication and teardown", async (t) => {
  const fixture = requireOk(await startPostgres());
  const { urls, containerId } = fixture;
  const clients: Client[] = [];
  t.after(async () => {
    try {
      await Promise.all(clients.map((client) => client.end()));
    } finally {
      requireOk(await fixture.stop());
      assert.equal(docker("container", "ls", "--all", "--quiet", "--filter", `id=${containerId}`), "");
    }
  });

  async function connect(connectionString: string) {
    const db = new Client({ connectionString, connectionTimeoutMillis: 5_000 });
    clients.push(db);
    await db.connect();
    return db;
  }
  const fusion = await connect(urls.fusion);
  const reader = await connect(urls.chain_reader);
  const ponder = await connect(urls.ponder);
  const migrator = await connect(urls.migrator);
  const cursor = "INSERT INTO fusion_app.consumer_cursor (scope_id, generation_id, stream_id, consumer)";

  await t.test("a loopback-only listener and tmpfs PGDATA serve isolated roles", async () => {
    assert.match(docker("port", containerId, "5432/tcp"), /^127\.0\.0\.1:[0-9]+$/);
    assert.equal(docker("exec", containerId, "stat", "-f", "-c", "%T", "/var/lib/postgresql/data"), "tmpfs");
    assert.deepEqual(
      (await fusion.query(`SELECT current_user, current_setting('server_version_num')::int / 10000 AS major`)).rows,
      [{ current_user: "fusion", major: 16 }],
    );
    await denied(fusion, "SET ROLE migrator");
    await denied(fusion, "CREATE SCHEMA private_copy");
    await denied(fusion, "CREATE TABLE public.other (x int)");
    await denied(fusion, "CREATE TABLE fusion_app.other (x int)");
    await denied(fusion, "DELETE FROM fusion_app.schema_migration");
    await denied(reader, "SELECT * FROM fusion_app.consumer_cursor");
    await denied(ponder, "SELECT * FROM fusion_app.job");
    await ponder.query("CREATE TEMP TABLE tmp(x int)");
    await denied(fusion, "CREATE TEMP TABLE tmp(x int)");
    assert.deepEqual(await migrateConsumer(""), {
      kind: "error",
      error: { code: "INVALID_MIGRATION_LOGIN" },
    });
    const incorrect = new URL(urls.migrator);
    incorrect.password = "incorrect";
    assert.deepEqual(await migrateConsumer(incorrect.href), {
      kind: "error",
      error: { code: "MIGRATION_IO", operation: "consumer", reason: "28P01" },
    });
  });

  await t.test("consumer work is durable, unique, scoped and constrained", async () => {
    await fusion.query(`${cursor} VALUES ('dev:fork-1', 'gen-1', 'local', 'vault')`);
    await assert.rejects(fusion.query(`${cursor} VALUES ('dev:fork-1', 'gen-1', 'local', 'vault')`), { code: "23505" });
    await assert.rejects(fusion.query(`${cursor} VALUES ('', 'gen-1', 'local', 'vault')`), { code: "23514" });
    await assert.rejects(fusion.query("UPDATE fusion_app.consumer_cursor SET through_block = 7"), { code: "23514" });
    await assert.rejects(fusion.query("UPDATE fusion_app.consumer_cursor SET partial_block = 7"), { code: "23514" });
    await fusion.query("UPDATE fusion_app.consumer_cursor SET through_block = 0, through_hash = $1", [hash]);
    const job = `INSERT INTO fusion_app.job (scope_id, generation_id, stream_id, consumer, kind, event_id,
      handler_version, block_number, block_hash, epoch) VALUES ('dev:fork-1','gen-1','local','vault','metadata',$1,1,7,$1,0)`;
    await fusion.query(job, [hash]);
    await assert.rejects(fusion.query(job, [hash]), { code: "23505" });
    await assert.rejects(fusion.query("UPDATE fusion_app.job SET state='running', attempts=1"), { code: "23514" });
    await fusion.query(`UPDATE fusion_app.job SET state='running', attempts=1, lease_token='lease-a',
                        lease_expires_at=now() + interval '1 minute'`);
    await assert.rejects(fusion.query("UPDATE fusion_app.job SET state='completed'"), { code: "23514" });
    requireOk(await migrateConsumer(urls.migrator));
    assert.deepEqual((await fusion.query("SELECT state, lease_token FROM fusion_app.job")).rows, [
      { state: "running", lease_token: "lease-a" },
    ]);
  });

  await candidate(ponder, published);
  requireOk(await fixture.publish(published));
  const heads = async () =>
    (await fusion.query("SELECT scope_id, generation_id, stream_id FROM chain_v1.stream_head")).rows;
  const initial = [{ scope_id: published.scopeId, generation_id: published.generationId, stream_id: "local" }];
  await t.test("only approved columns and scoped read-only views are accessible", async () => {
    assert.deepEqual(await heads(), initial);
    assert.equal((await reader.query("SELECT * FROM chain_v1.checkpoint")).rowCount, 1);
    await assert.rejects(fusion.query("SELECT private_note FROM chain_v1.stream_head"), { code: "42703" });
    await denied(migrator, "SELECT private_note FROM ponder_g1.stream_head");
    await denied(migrator, "UPDATE ponder_g1.checkpoint SET log_count = 9");
    await denied(fusion, "SELECT * FROM ponder_g1.stream_head");
    await denied(fusion, "DELETE FROM ponder_g1.event_log");
    await denied(fusion, "UPDATE chain_v1.checkpoint SET log_count = 9");
    await denied(fusion, "DELETE FROM chain_v1.stream_head");
    await denied(fusion, "INSERT INTO chain_v1.event_log DEFAULT VALUES");
    await denied(fusion, "DROP VIEW chain_v1.event_log");
    await denied(reader, "DELETE FROM chain_v1.portfolio");
    await denied(ponder, "CREATE OR REPLACE VIEW chain_v1.stream_head AS SELECT 1");

    await reader.query(
      `INSERT INTO chain_ops.verified_head
        (scope_id,runtime_generation,block_number,block_hash,verified_at,expires_at,generation_id,
         chain_id,profile,instance_id,deployment_hash,manifest_hash,factory,executor,block_timestamp)
       SELECT scope_id,repeat('a',64),7,$1,now(),now()+interval '1 minute',generation_id,
              31337,'fixture',$1,$1,$1,$2,$3,100
       FROM (VALUES ('dev:fork-1','gen-1'),('other','gen-1'),('dev:fork-1','stale')) AS rows(scope_id,generation_id)`,
      [hash, factory, vault],
    );
    await denied(fusion, "SELECT * FROM chain_ops.verified_head");
    await denied(fusion, "DELETE FROM chain_ops.active_head");
    assert.deepEqual((await fusion.query("SELECT scope_id FROM chain_ops.active_head")).rows, [
      { scope_id: published.scopeId },
    ]);
  });

  const visible = async () =>
    (await fusion.query("SELECT vault, symbol FROM fusion_app.canonical_token_enrichment")).rows;
  await t.test("only completed metadata with a matching canonical source is visible", async () => {
    await fusion.query(
      `INSERT INTO fusion_app.token_enrichment
      (scope_id, generation_id, stream_id, token, source_event_id, enrichment_version, name, symbol, provenance)
      VALUES ('dev:fork-1', 'gen-1', 'local', $1, $2, 1, 'Stock Basket', 'STOK', 'indexed')`,
      [vault, hash],
    );
    assert.deepEqual(await visible(), []);
    await fusion.query("UPDATE fusion_app.job SET state = 'completed', lease_token = NULL, lease_expires_at = NULL");
    assert.deepEqual(await visible(), [{ vault, symbol: "STOK" }]);
    await ponder.query("UPDATE ponder_g1.event_log SET block_hash = $1", [`0x${"cd".repeat(32)}`]);
    assert.deepEqual(await visible(), []);
    await ponder.query("UPDATE ponder_g1.event_log SET block_hash = $1", [hash]);
    await ponder.query("UPDATE ponder_g1.portfolio SET creation_event_id = $1", [`0x${"de".repeat(32)}`]);
    assert.deepEqual(await visible(), []);
    await ponder.query("UPDATE ponder_g1.portfolio SET creation_event_id = $1", [hash]);
    assert.deepEqual(await visible(), [{ vault, symbol: "STOK" }]);
    await assert.rejects(fusion.query("DELETE FROM fusion_app.canonical_token_enrichment"), { code: "55000" });
  });
  await t.test("a missing or replaced HTTP boundary cannot redirect SQL readers", async () => {
    const next = { ...published, generationId: "gen-2", schema: "ponder_g2", throughBlock: 8n };
    await candidate(ponder, next);
    assert.deepEqual(await heads(), initial);
    assert.deepEqual(await fixture.publish({ ...next, schema: 'ponder_g1"; DROP SCHEMA chain_v1 CASCADE; --' }), {
      kind: "error",
      error: { code: "INVALID_PUBLICATION" },
    });
    for (const mismatch of [
      { throughHash: `0x${"cd".repeat(32)}` },
      { throughBlock: 7n },
      { scopeId: "other" },
      { generationId: "gen-1" },
    ]) {
      assert.deepEqual(await fixture.publish({ ...next, ...mismatch }), {
        kind: "error",
        error: { code: "UNPROVEN_PUBLICATION" },
      });
      assert.deepEqual(await heads(), initial);
      assert.deepEqual(await visible(), [{ vault, symbol: "STOK" }]);
    }
    requireOk(await fixture.publish(next));
    await ponder.query("DROP SCHEMA ponder_g1 CASCADE");
    assert.deepEqual(await heads(), [{ scope_id: published.scopeId, generation_id: "gen-2", stream_id: "local" }]);
    assert.deepEqual(await visible(), []);
    assert.deepEqual((await fusion.query("SELECT generation_id, through_block FROM fusion_app.consumer_cursor")).rows, [
      { generation_id: "gen-1", through_block: "0" },
    ]);
  });
});

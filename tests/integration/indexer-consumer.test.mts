import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { startConsumer } from "../../backend/src/indexing/consumer.js";
import { migrateConsumer } from "../../packages/indexer/db/migrate.js";
import { err, none, ok, some, type Result } from "@fusion/catalog-contracts";
import { Client, Pool } from "pg";
import { commitPage, reconcileCursor } from "../../backend/src/indexing/cursor.js";
import { readHistory } from "../../backend/src/indexing/history.js";
import type { EventLog, Head, Page } from "../../backend/src/indexing/model.js";
import { finishMetadata, recoverJobs } from "../../backend/src/indexing/worker.js";
import { createChainTables } from "../helpers/indexer-tables.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";

function requireOk<T, E>(result: Result<T, E>): T {
  if (result.kind === "error") assert.fail(JSON.stringify(result.error));
  return result.value;
}

const scope = { scopeId: "dev:local", generationId: "g3", streamId: "local" } as const;
const hex = (byte: string, length = 32): `0x${string}` => `0x${byte.repeat(length)}`;
const factory = hex("ab", 20);
const head: Head = { ...scope, fromBlock: 7n, throughBlock: 7n, throughHash: hex("aa"), revision: 1n };
const target = { ...head, throughTimestamp: 100n, logCount: 4, previousHash: null, sourceCounts: { [factory]: 4 } };

async function install(ponder: Client): Promise<EventLog[]> {
  await createChainTables(ponder, "ponder_g3");
  const key = [scope.scopeId, scope.generationId, head.throughHash];
  await ponder.query(
    "INSERT INTO ponder_g3.source VALUES ($1,$2,'local',$4,'clanker-vault',5,$4,31337,31337,7,7,NULL,$3,'v5')",
    [...key, factory],
  );
  await ponder.query("INSERT INTO ponder_g3.stream_head VALUES ($1,$2,'local',7,7,$3,1)", key);
  await ponder.query("INSERT INTO ponder_g3.checkpoint VALUES ($1,$2,'local',7,7,$3,100,NULL,4,$4)", [
    ...key,
    target.sourceCounts,
  ]);
  const logs: EventLog[] = [];
  for (const tx of [1, 2]) {
    const vault = hex(`0${tx}`, 20);
    const seed = hex(`1${tx}`);
    const creation = hex(`2${tx}`);
    for (const kind of ["Deposited", "PortfolioCreated"] as const) {
      const log: EventLog = {
        ...scope,
        eventId: kind === "Deposited" ? seed : creation,
        sourceId: factory,
        blockNumber: 7n,
        blockHash: head.throughHash,
        blockTimestamp: 100n,
        transactionHash: hex(`3${tx}`),
        transactionIndex: tx,
        logIndex: logs.length,
        emitter: kind === "Deposited" ? vault : factory,
        kind,
        topics: [seed],
        data: "0x",
      };
      await ponder.query(
        "INSERT INTO ponder_g3.event_log VALUES ($1,$2,'local',$4,$5,7,$3,100,$6,$7,$8,$9,$10,$11,'0x')",
        [...key, log.eventId, factory, log.transactionHash, tx, logs.length, log.emitter, kind, log.topics],
      );
      logs.push(log);
    }
    const values = [scope.scopeId, scope.generationId, vault, seed, factory];
    await ponder.query(
      "INSERT INTO ponder_g3.settlement VALUES ($1,$2,'local',$4,$3,'Deposited',$5,98,100,ARRAY[1])",
      values,
    );
    await ponder.query(
      "INSERT INTO ponder_g3.portfolio VALUES ($1,$2,'local',$3,$5,$5,$5,$3,$6,$4,98,100,$7,' STOK ',7,true)",
      [...values, creation, tx === 1 ? " Stock Basket " : ""],
    );
  }
  return logs;
}

test("durable partial cursor, rollback, metadata retry and replay on PostgreSQL", async (t) => {
  const fixture = requireOk(await startPostgres());
  const ponder = new Client({ connectionString: fixture.urls.ponder });
  const pool = new Pool({ connectionString: fixture.urls.fusion });
  t.after(async () => {
    try {
      await Promise.all([ponder.end(), pool.end()]);
    } finally {
      requireOk(await fixture.stop());
    }
  });
  await ponder.connect();
  const logs = await install(ponder);
  requireOk(
    await fixture.publish({
      schema: "ponder_g3",
      scopeId: scope.scopeId,
      generationId: scope.generationId,
      throughBlock: 7n,
      throughHash: head.throughHash,
    }),
  );
  const store = { ...scope, pool, signal: new AbortController().signal };
  const read = () => readHistory(store, { block: 7n, hash: head.throughHash });
  const current = (head: Head) => reconcileCursor(store, head, async () => assert.fail("Unexpected rewind"));
  const initial = requireOk(await current(head));
  const first: Page = {
    target,
    logs: logs.slice(0, 2),
    partial: some({ block: 7n, hash: head.throughHash, transactionIndex: 1, logIndex: 1, consumed: 2 }),
  };
  const second: Page = { target, logs: logs.slice(2), partial: none() };

  await t.test("a skipped group and an abort inside the transaction both leave the stream untouched", async () => {
    assert.deepEqual(await commitPage(store, initial, second), err({ code: "COVERAGE_GAP" }));
    const controller = new AbortController();
    assert.deepEqual(
      await commitPage({ ...store, signal: controller.signal }, initial, first, () => controller.abort()),
      err({ code: "STOPPED" }),
    );
    assert.equal((await pool.query("SELECT 1 FROM fusion_app.consumer_cursor")).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM fusion_app.job")).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM fusion_app.trade_contribution")).rowCount, 0);
  });
  await t.test("partial groups resume exactly once and reject a stale competing writer", async () => {
    const contenders = await Promise.all([commitPage(store, initial, first), commitPage(store, initial, first)]);
    assert.equal(contenders.filter((result) => result.kind === "ok").length, 1);
    assert.deepEqual(
      contenders.find((result) => result.kind === "error"),
      err({ code: "STALE_BATCH" }),
    );
    const partial = contenders.find((result) => result.kind === "ok")?.value;
    const restart = requireOk(await current(head));
    assert.deepEqual(restart, partial);
    assert.equal((await pool.query("SELECT 1 FROM fusion_app.trade_contribution")).rowCount, 1);
    assert.deepEqual(await read(), err({ code: "COVERAGE_GAP" }));
    assert.equal((await pool.query("SELECT 1 FROM fusion_app.consumer_anchor")).rowCount, 0);
    assert.deepEqual(await commitPage(store, initial, first), err({ code: "STALE_BATCH" }));
    const complete = requireOk(await commitPage(store, restart, second));
    assert.deepEqual(complete.through, some({ block: 7n, hash: head.throughHash }));
    const history = requireOk(await read());
    assert.equal(history.ledger.platform, 200n);
    assert.deepEqual(
      history.registry.deposits.map((d) => d.value.name),
      [none(), some("Stock Basket")],
    );
    assert.equal((await pool.query("SELECT 1 FROM fusion_app.consumer_anchor")).rowCount, 1);
  });
  await t.test("upgrade requeues only exhausted jobs on the canonical prefix, once", async () => {
    const migrator = new Client({ connectionString: fixture.urls.migrator });
    await migrator.connect();
    try {
      // Model the pre-upgrade table after a timed-out worker and one unrelated failure.
      await migrator.query("DELETE FROM fusion_app.schema_migration WHERE version=16");
      await pool.query(`UPDATE fusion_app.job SET state='failed', attempts=5,
        failure_code=CASE WHEN event_id=$1 THEN 'ATTEMPTS_EXHAUSTED' ELSE 'MISSING_METADATA' END`, [logs[1].eventId]);
      requireOk(await migrateConsumer(fixture.urls.migrator));
      const states = async () => (await pool.query("SELECT state,attempts,failure_code FROM fusion_app.job ORDER BY event_id")).rows;
      assert.deepEqual(await states(), [
        { state: "pending", attempts: 0, failure_code: null },
        { state: "failed", attempts: 5, failure_code: "MISSING_METADATA" },
      ]);
      await pool.query("UPDATE fusion_app.job SET failure_code='ATTEMPTS_EXHAUSTED' WHERE state='failed'");
      requireOk(await migrateConsumer(fixture.urls.migrator));
      assert.equal((await states())[1].state, "failed");
      await pool.query("UPDATE fusion_app.job SET state='pending', attempts=0, failure_code=NULL");
    } finally {
      await migrator.end();
    }
  });
  const visible = async () =>
    (await pool.query("SELECT token,name,symbol FROM fusion_app.canonical_token_enrichment ORDER BY token")).rows;
  await t.test("normalization, delayed metadata, and an expired final lease stay distinguishable", async () => {
    const delay = requireOk(await recoverJobs(store, 60_000));
    assert.equal(delay.kind, "some");
    assert.deepEqual(await visible(), [{ token: hex("01", 20), name: "Stock Basket", symbol: "STOK" }]);
    const eventId = logs[3].eventId;
    await pool.query(
      "UPDATE fusion_app.job SET state='running',next_retry_at=NULL,lease_token='old',lease_expires_at=now()-interval '1 minute' WHERE event_id=$1",
      [eventId],
    );
    assert.deepEqual(await finishMetadata(store, { eventId, token: "old", epoch: 0n }), err({ code: "STALE_LEASE" }));
    await ponder.query("UPDATE ponder_g3.portfolio SET name='Late' WHERE creation_event_id=$1", [eventId]);
    assert.deepEqual(requireOk(await recoverJobs(store, 60_000)), none());
    assert.equal((await visible()).length, 2);
  });
  await t.test("a blocked metadata write does not delay cursor reconciliation", async () => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/sql/live?")) {
        res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
        return;
      }
      res.end(JSON.stringify({ rows: [{ scope_id: scope.scopeId, generation_id: scope.generationId, stream_id: "local",
        from_block: "7", through_block: "7", through_hash: head.throughHash, revision: "1" }] }));
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const blocker = await pool.connect();
    const leased = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const errors: string[] = [];
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE fusion_app.token_enrichment IN SHARE MODE");
    await pool.query("UPDATE fusion_app.job SET state='pending', attempts=0 WHERE event_id=$1", [logs[1].eventId]);
    const consumer = startConsumer({
      ...scope, databaseUrl: fixture.urls.fusion, ponderSqlUrl: `http://127.0.0.1:${addr.port}/sql`,
    }, {
      onError: failure => errors.push(failure.code),
      onPhase(phase) {
        if (phase === "leased") leased.resolve();
        if (phase === "published") done.resolve();
      },
    });
    try {
      await Promise.race([leased.promise, once(AbortSignal.timeout(5000), "abort").then(() => assert.fail("Lease timed out"))]);
      assert.deepEqual(await consumer.reconcile(), ok(undefined));
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM fusion_app.job WHERE state='running'")).rows[0].n, 1);
      await blocker.query("COMMIT");
      await Promise.race([done.promise, once(AbortSignal.timeout(5000), "abort").then(() => assert.fail("Publication timed out"))]);
      assert.deepEqual(errors, []);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await consumer.stop();
      server.closeAllConnections();
      server.close();
    }
  });
  await t.test(
    "absence leaves state intact, a verified replacement rewinds, and a returning event reuses its effect",
    async () => {
      const replacement = hex("bb");
      assert.deepEqual(await current({ ...head, throughHash: replacement }), err({ code: "HEAD_UNAVAILABLE" }));
      assert.equal((await visible()).length, 2);
      async function replace(blockHash: string) {
        await ponder.query("UPDATE ponder_g3.stream_head SET through_hash=$1", [blockHash]);
        await ponder.query("UPDATE ponder_g3.checkpoint SET through_hash=$1", [blockHash]);
      }
      await replace(replacement);
      assert.deepEqual(await read(), err({ code: "COVERAGE_GAP" }));
      assert.deepEqual(await visible(), []);
      const changed = { ...head, throughHash: replacement };
      const rewind = requireOk(await reconcileCursor(store, changed, async () => ok(changed)));
      assert.equal(rewind.epoch, 1n);
      assert.equal((await pool.query("SELECT 1 FROM fusion_app.trade_contribution")).rowCount, 0);
      assert.deepEqual(rewind.through, none());
      await replace(head.throughHash);
      const replay = requireOk(await commitPage(store, rewind, first));
      requireOk(await commitPage(store, replay, second));
      assert.equal(requireOk(await read()).ledger.platform, 200n);
      assert.equal((await visible()).length, 2);
      assert.deepEqual((await pool.query("SELECT attempts FROM fusion_app.job ORDER BY event_id")).rows, [
        { attempts: 1 },
        { attempts: 2 },
      ]);
    },
  );
  await t.test(
    "a shorter verified head keeps the shared prefix, fences the old lease and requeues surviving work",
    async () => {
      const later = { ...head, throughBlock: 8n, throughHash: hex("cc"), revision: 2n };
      const empty = {
        ...later,
        fromBlock: 8n,
        previousHash: head.throughHash,
        logCount: 0,
        sourceCounts: { [factory]: 0 },
        throughTimestamp: 101n,
      };
      await ponder.query("UPDATE ponder_g3.stream_head SET through_block=8,through_hash=$1,revision=2", [
        later.throughHash,
      ]);
      await ponder.query("INSERT INTO ponder_g3.checkpoint VALUES ($1,$2,'local',8,8,$3,101,$4,0,$5)", [
        scope.scopeId,
        scope.generationId,
        later.throughHash,
        head.throughHash,
        empty.sourceCounts,
      ]);
      const prior = requireOk(await current(later));
      const completed = requireOk(await commitPage(store, prior, { target: empty, logs: [], partial: none() }));
      const eventId = logs[3].eventId;
      await pool.query("DELETE FROM fusion_app.token_enrichment WHERE source_event_id=$1", [eventId]);
      await pool.query(
        "UPDATE fusion_app.job SET state='running',lease_token='delayed',lease_expires_at=now()+interval '1 minute' WHERE event_id=$1",
        [eventId],
      );
      await ponder.query("UPDATE ponder_g3.stream_head SET through_block=7,through_hash=$1,revision=1", [
        head.throughHash,
      ]);
      await ponder.query("DELETE FROM ponder_g3.checkpoint WHERE through_block=8");
      // During a same-generation rebuild HTTP and SQL may agree on a
      // shorter prefix while /ready still reports backfill.
      const unavailable = err({ code: "PONDER_NOT_READY" } as const);
      assert.deepEqual(await reconcileCursor(store, head, async () => unavailable), unavailable);
      assert.deepEqual(await reconcileCursor(store, head, async () => ok(later)), err({ code: "STALE_BATCH" }));
      assert.deepEqual((await pool.query("SELECT through_block,epoch FROM fusion_app.consumer_cursor")).rows, [
        { through_block: "8", epoch: completed.epoch.toString() },
      ]);
      assert.equal(
        (await pool.query("SELECT 1 FROM fusion_app.job WHERE state='running' AND lease_token='delayed'")).rowCount,
        1,
      );
      const common = requireOk(await reconcileCursor(store, head, async () => ok(head)));
      assert.equal(common.epoch, prior.epoch + 1n);
      assert.deepEqual(common.through, prior.through);
      assert.deepEqual(
        await finishMetadata(store, { eventId, token: "delayed", epoch: prior.epoch }),
        err({ code: "STALE_LEASE" }),
      );
      assert.deepEqual(requireOk(await recoverJobs(store, 60_000)), none());
      assert.equal((await visible()).length, 2);
    },
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import { runDatabaseCommand } from "../../packages/indexer/db/activation.js";
import { finishMetadata } from "../../backend/src/indexing/worker.js";
import { deployV5, scopeId, shares, spent, type Creation } from "../../scripts/indexer/anvil.mjs";
import { checkChain, progress, recordEvidence, verifyEffects } from "../../scripts/indexer/evidence.mjs";
import { requireOk, startAnvil, startFusion, startPonder, until, type Ponder } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { backfillRpc, sqlRelay } from "../../scripts/indexer/relay.mjs";

test("V5 creation, durable Fusion recovery and canonical replacement", async (t) => {
  const pg = requireOk(await startPostgres());
  const pool = new Pool({ connectionString: pg.urls.fusion, connectionTimeoutMillis: 5_000 });
  const services: { stop(): Promise<void> }[] = [];
  function track<T extends { stop(): Promise<void> }>(service: T) {
    services.push(service);
    return service;
  }
  t.after(async () => {
    try {
      const stopped = await Promise.allSettled(services.reverse().map((s) => s.stop()));
      await pool.end();
      for (const result of stopped) if (result.status === "rejected") throw result.reason;
    } finally {
      requireOk(await pg.stop());
    }
  });

  const record = await recordEvidence(pool);
  const anvil = track(await startAnvil());
  const deployment = await deployV5(anvil.rpc);
  const { client, anchor } = deployment;
  await record("deployment", { factory: deployment.address, start: anchor.blockNumber, hash: anchor.blockHash });
  const g1 = track(await startPonder(deployment, anvil.rpc, pg.urls.ponder, "g1"));
  const emptyHead = await client.getBlock();
  const firstHead = await g1.ready(emptyHead.hash);
  const activation = {
    MIGRATOR_DATABASE_URL: pg.urls.migrator,
    PONDER_DATABASE_URL: pg.urls.ponder,
    PONDER_SQL_URL: g1.sqlUrl,
    CHAIN_SCOPE_ID: scopeId,
    INDEX_GENERATION_ID: "g1",
    DATABASE_SCHEMA: firstHead.schema,
  };
  assert.deepEqual(await runDatabaseCommand("publish", { ...activation, INDEX_GENERATION_ID: "g2" }), {
    kind: "error",
    error: { code: "LOCAL_HEAD_UNAVAILABLE" },
  });
  requireOk(await runDatabaseCommand("publish", activation));
  const relay = track(await sqlRelay(g1.sqlUrl));
  const run = (mode?: Parameters<typeof startFusion>[3]) =>
    track(startFusion(pg.urls.fusion, relay.sqlUrl, "g1", mode));
  const snapshot = () => progress(pool, "g1");
  async function consumed(hash: string, expected: Creation[], generation = "g1") {
    await until("Fusion consumed " + hash, async () => {
      const state = await progress(pool, generation);
      return state.cursor?.through_hash === hash && state.effects.length === expected.length;
    });
    const state = await progress(pool, generation);
    verifyEffects(state, expected);
    assert.equal(state.cursor?.through_hash, hash);
    return state;
  }
  const inspect = async (indexer: Ponder, creations: Creation[], last: Creation) => {
    await indexer.ready(last.block.hash);
    const checkpoints = await checkChain(indexer, deployment, creations, last.block.number);
    const [deposit, creation] = last.logs;
    await record("receipt " + last.vault, {
      block: last.block.number,
      hash: last.block.hash,
      transaction: creation.transactionHash,
      deposit: { id: last.seedId, index: deposit.logIndex },
      creation: { id: last.eventId, index: creation.logIndex },
      shares,
      spent,
    });
    return checkpoints;
  };
  relay.faults.duplicate = true;
  let worker = run();
  await worker.received("caughtUp");
  await until("live progress subscription", () => relay.streams.size === 1);
  await record("empty prefix", await consumed(emptyHead.hash, []));

  // A single reader statement sees a consistent instant, including under
  // concurrent Ponder commits. Check the expected receipt count independently.
  const observe = async () => {
    const result = await pool.query(
      `SELECT c.through_hash,c.log_count,count(l.event_id)::int AS visible
      FROM chain_v1.checkpoint c LEFT JOIN chain_v1.event_log l
      ON l.block_hash=c.through_hash AND l.block_number=c.through_block
      WHERE c.through_block=$1 GROUP BY c.through_hash,c.log_count`,
      [emptyHead.number + 1n],
    );
    return result.rows;
  };
  assert.deepEqual(await observe(), []);
  const first = await deployment.create("stock-basket");
  let reads = 0;
  await until("atomic checkpoint with both receipt logs", async () => {
    worker.alive();
    const rows = await observe();
    reads++;
    if (!rows.length) return false;
    assert.deepEqual(rows, [{ through_hash: first.block.hash, log_count: 2, visible: 2 }]);
    return true;
  });
  const checkpoints = await inspect(g1, [first], first);
  const initial = await consumed(first.block.hash, [first]);
  assert.ok(relay.counts.duplicates > 0);
  assert.equal(initial.jobs[0].attempts, 1);
  assert.equal(relay.counts.live, 1);
  await record("live duplicate notifications", {
    reads,
    duplicates: relay.counts.duplicates,
    checkpoints,
    ...initial,
  });
  await worker.shutdown();

  // No helper mines a heartbeat block. The only transaction while Fusion is
  // down must be discovered from the startup read on a silent chain.
  let beforeSecond = await client.snapshot();
  const second = await deployment.create("offline");
  await inspect(g1, [first, second], second);
  assert.deepEqual(await snapshot(), initial);
  await run("expire").crashed();
  const lease = async (item: Creation) => {
    const result = await pool.query(
      `SELECT lease_token,epoch FROM fusion_app.job WHERE event_id=$1
      AND generation_id='g1' AND state='running' AND lease_expires_at>clock_timestamp()`,
      [item.eventId],
    );
    const row = z.object({ lease_token: z.string(), epoch: z.string() }).parse(result.rows[0]);
    return { token: row.lease_token, eventId: item.eventId, epoch: BigInt(row.epoch) };
  };
  const old = await lease(second);
  const store = { pool, scopeId, generationId: "g1", signal: new AbortController().signal };
  const stale = { kind: "error", error: { code: "STALE_LEASE" } };
  await record("crash with lease", await snapshot());
  worker = run();
  await worker.received("caughtUp");
  const recovered = await consumed(second.block.hash, [first, second]);
  assert.equal(recovered.count, 2);
  assert.equal(recovered.jobs[1].attempts, 2);
  assert.equal(recovered.cursor?.through_block, String(second.block.number));
  assert.equal((await client.getBlock()).hash, second.block.hash);
  assert.deepEqual(await finishMetadata(store, old), stale);
  await record("downtime and expired lease recovery", recovered);
  for (let restart = 1; restart <= 2; restart++) {
    await worker.shutdown();
    worker = run();
    await worker.received("caughtUp");
    const current = await snapshot();
    assert.deepEqual(current, recovered);
    await record("idle restart " + restart, current);
  }
  async function replace(salt: string) {
    await client.revert({ id: beforeSecond });
    beforeSecond = await client.snapshot();
    const next = await deployment.create(salt);
    assert.equal(next.block.number, second.block.number);
    assert.notEqual(next.block.hash, second.block.hash);
    assert.notEqual(next.vault, second.vault);
    await inspect(g1, [first, next], next);
    return next;
  }
  // Live updates may arrive while a backfill still serves a short HTTP
  // prefix. Never discard a saved cursor or cancel a job on that basis.
  relay.faults.notReady = true;
  const replacement = await replace("replacement");
  await worker.received("PONDER_NOT_READY");
  assert.ok(relay.counts.notReady > 0);
  const suspended = await snapshot();
  assert.deepEqual(suspended.cursor, recovered.cursor);
  assert.deepEqual(suspended.jobs, recovered.jobs);
  assert.deepEqual(suspended.effects, initial.effects);
  await record("unready source defers rewind", suspended);
  relay.faults.notReady = false;
  const changed = await consumed(replacement.block.hash, [first, replacement]);
  assert.equal(changed.cursor?.epoch, "1");
  assert.deepEqual(await finishMetadata(store, old), stale);
  assert.deepEqual(await snapshot(), changed);
  await record("live replacement and rejected late completion", changed);
  await worker.shutdown();

  const before = await replace("rollback");
  assert.deepEqual((await snapshot()).effects, initial.effects, "hide orphan before Fusion reconciliation");
  await run("beforeCommit").crashed();
  const rolledBack = await snapshot();
  assert.equal(rolledBack.cursor?.through_hash, first.block.hash);
  assert.equal(
    rolledBack.jobs.find((job) => job.event_id === before.eventId),
    undefined,
  );
  verifyEffects(rolledBack, [first]);
  await record("rollback before commit", rolledBack);
  worker = run();
  await worker.received("caughtUp");
  await record("rollback recovery", await consumed(before.block.hash, [first, before]));
  await worker.shutdown();

  const after = await replace("committed");
  await run("afterCommit").crashed();
  const pending = await snapshot();
  assert.equal(pending.cursor?.through_hash, after.block.hash);
  assert.equal(pending.jobs.find((job) => job.event_id === after.eventId)?.state, "pending");
  assert.deepEqual(pending.effects, initial.effects);
  await record("crash after cursor commit", pending);
  relay.faults.holdDb = true;
  const pair = [run(), run()];
  await until("both consumer reads in flight", () => relay.pendingDb.size === 2);
  relay.release();
  await Promise.all(pair.map((w) => w.received("caughtUp")));
  const concurrent = await consumed(after.block.hash, [first, after]);
  assert.equal(concurrent.jobs.find((job) => job.event_id === after.eventId)?.attempts, 1);
  await record("two consumers resume one pending job", concurrent);
  await Promise.all(pair.map((w) => w.shutdown()));

  // The stale worker still has a valid token and epoch. Even before the next
  // reconciliation cancels its row, the changed chain proof must fence it.
  const orphan = await replace("orphaned-lease");
  await run("leased").crashed();
  const activeLease = await lease(orphan);
  const last = await replace("canonical");
  const unchangedLease = await lease(orphan);
  assert.ok(unchangedLease.token === activeLease.token && unchangedLease.epoch === activeLease.epoch);
  assert.deepEqual(await finishMetadata(store, activeLease), stale);
  worker = run();
  await worker.received("caughtUp");
  const final = await consumed(last.block.hash, [first, last]);
  assert.deepEqual(await finishMetadata(store, activeLease), stale);
  assert.equal(
    (await pool.query("SELECT 1 FROM fusion_app.token_enrichment WHERE source_event_id=$1", [orphan.eventId])).rowCount,
    0,
  );
  await record("reorg during a valid lease", final);
  await worker.shutdown();

  // Force the subscription race by holding the first EventSource request
  // before the server establishes its baseline. Only renewal can see the gap.
  relay.faults.holdLive = true;
  const opened = relay.counts.live;
  worker = run("renew");
  await worker.received("caughtUp");
  await until("held live setup", () => relay.pendingLive.size === 1);
  await client.mine({ blocks: 1 });
  const missed = await client.getBlock();
  await g1.ready(missed.hash);
  assert.deepEqual(await snapshot(), final);
  relay.release();
  const renewed = await consumed(missed.hash, [first, last]);
  assert.ok(relay.counts.live >= opened + 2);
  await record("lost setup notification recovered on renewal", renewed);
  const connections = relay.counts.live;
  relay.disconnect();
  await worker.received("PONDER_DISCONNECTED");
  await until("stream reconnect", () => relay.counts.live > connections);
  await client.mine({ blocks: 1 });
  const empty = await client.getBlock();
  const reconnected = await consumed(empty.hash, [first, last]);
  await record("reconnected empty block", reconnected);
  await worker.shutdown();

  await client.mine({ blocks: 1 });
  const cancelled = await client.getBlock();
  await g1.ready(cancelled.hash);
  relay.faults.holdDb = true;
  worker = run();
  await until("in-flight read", () => relay.pendingDb.size > 0);
  const shutdown = worker.shutdown();
  await worker.received("stopping");
  relay.release();
  await shutdown;
  assert.deepEqual(await snapshot(), reconnected);
  await record("cancelled drain", { held: cancelled.hash, ...reconnected });
  await g1.stop();

  // Move far enough past the bounded source in block time for Ponder to use
  // its historical indexing path. The extra empty blocks must not be consumed.
  await client.mine({ blocks: 40, interval: 10 });
  const historical = track(await backfillRpc(anvil.rpc));
  let prior: Awaited<ReturnType<typeof progress>> | undefined;
  for (const generation of ["g2", "g2", "g3"]) {
    const indexer = track(await startPonder(deployment, historical.url, pg.urls.ponder, generation, last.block.number));
    if (!prior) {
      await until("historical log request", () => {
        indexer.alive();
        return historical.paused();
      });
      const result = await fetch(indexer.sqlUrl + "/live");
      assert.equal(result.status, 503);
      assert.match(await result.text(), /backfill/);
      historical.release();
      await record("live unavailable during historical indexing", { status: 503 });
    }
    const proof = await indexer.ready(last.block.hash);
    const rows = await checkChain(indexer, deployment, [first, last], last.block.number);
    requireOk(await pg.publish(proof));
    const fresh = track(startFusion(pg.urls.fusion, indexer.sqlUrl, generation));
    await fresh.received("caughtUp");
    const replay = await consumed(last.block.hash, [first, last], generation);
    assert.equal(replay.count, 2);
    assert.deepEqual(replay.effects, final.effects);
    if (prior) assert.deepEqual(replay, prior);
    await record("bounded " + generation + (prior ? " replay" : " backfill"), { checkpoints: rows, ...replay });
    prior = replay;
    await fresh.shutdown();
    await indexer.stop();
  }
});

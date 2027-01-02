import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { err, none, ok } from "@fusion/catalog-contracts";
import { startConsumer, type ConsumerError } from "../../../backend/src/indexing/consumer.js";
import { PonderReader } from "../../../backend/src/indexing/ponder.js";
import { runDatabaseCommand } from "../../../packages/indexer/db/activation.js";

async function transport(t: TestContext, handler: RequestListener) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return {
    databaseUrl: "postgresql://fusion:unused@127.0.0.1:1/fixture",
    ponderSqlUrl: `http://127.0.0.1:${address.port}/sql`,
    scopeId: "fixture",
    generationId: "g1",
  };
}

async function until(condition: () => boolean) {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail("Timed out waiting for local SQL transport");
    await delay(10);
  }
}

const hash = `0x${"ab".repeat(32)}`;
const factory = `0x${"34".repeat(20)}`;
const scope = { scope_id: "fixture", generation_id: "g1", stream_id: "local" };
const block = 9007199254740993n;
const boundary = { ...scope, from_block: String(block), through_block: String(block), through_hash: hash };

test("publication distinguishes pending heads, invalid proof inputs and database failures", async (t) => {
  let ready = false;
  let rows: unknown[] = [];
  let reads = 0;
  const settings = await transport(t, (req, res) => {
    if (req.url === "/ready") return res.writeHead(ready ? 200 : 503).end();
    reads++;
    res.end(JSON.stringify({ rows }));
  });
  const publish = () => runDatabaseCommand("publish", {
    PONDER_DATABASE_URL: "postgresql://ponder:unused@127.0.0.1:1/fixture",
    MIGRATOR_DATABASE_URL: "postgresql://migrator:offline@127.0.0.1:1/fixture",
    PONDER_SQL_URL: settings.ponderSqlUrl,
    CHAIN_SCOPE_ID: settings.scopeId,
    INDEX_GENERATION_ID: settings.generationId,
    DATABASE_SCHEMA: "ponder_g1",
  });
  assert.deepEqual(await publish(), err({ code: "PONDER_NOT_READY" }));
  assert.equal(reads, 0);
  ready = true;
  assert.deepEqual(await publish(), err({ code: "LOCAL_HEAD_UNAVAILABLE" }));
  const row = { ...scope, through_block: String(block), through_hash: hash };
  for (rows of [[row, row], [{ ...row, through_hash: "bad" }], [{ ...row, generation_id: "g2" }]]) {
    assert.deepEqual(await publish(), err({ code: "LOCAL_HEAD_INVALID" }));
  }
  rows = [row];
  const db = await publish();
  assert.equal(db.kind, "error");
  assert.equal(db.error.code, "MIGRATION_IO");
});

test("invalid limits fail before connecting or issuing unbounded reads", async (t) => {
  const settings = await transport(t, () => assert.fail("invalid limits must not reach the transport"));
  for (const options of [{ pageSize: 0 }, { maxGroupSize: Infinity }, { renewalMs: -1 }, { leaseMs: 0.5 }]) {
    const consumer = startConsumer(settings, {
      ...options,
      onError: (error) => assert.equal(error.code, "INVALID_OPTIONS"),
    });
    assert.deepEqual(await consumer.reconcile(), err({ code: "INVALID_OPTIONS" }));
    assert.deepEqual(await consumer.stop(), ok(undefined));
  }
});

test("rewind readiness requires a healthy response and re-reads the scoped SQL head", async (t) => {
  let ready = false;
  let reads = 0;
  const settings = await transport(t, (req, res) => {
    if (req.url === "/ready") {
      res.writeHead(ready ? 200 : 503).end();
      return;
    }
    assert.ok(req.url?.startsWith("/sql/db?sql="));
    reads++;
    res.end(JSON.stringify({ rows: [{ ...boundary, revision: "1" }] }));
  });
  const reader = new PonderReader(settings, 2_000, new AbortController().signal);
  assert.deepEqual(await reader.readyHead(), err({ code: "PONDER_NOT_READY" }));
  assert.equal(reads, 0);
  ready = true;
  const checked = await reader.readyHead();
  assert.equal(checked.kind, "ok");
  assert.equal(checked.value.throughHash, hash);
  assert.equal(reads, 1);
});

test("actual @ponder/client GET decoding preserves decimal precision, nullable anchors and topic order", async (t) => {
  const payloads = [
    { ...boundary, revision: "1" },
    { ...boundary, through_timestamp: "100", previous_hash: null, log_count: 2, source_counts: { [factory]: 2 } },
    {
      ...scope,
      event_id: hash,
      source_id: factory,
      block_number: String(block),
      block_hash: hash,
      block_timestamp: "100",
      transaction_hash: hash,
      transaction_index: 3,
      log_index: 4,
      emitter: factory,
      kind: "PortfolioCreated",
      topics: [hash, `0x${"01".repeat(32)}`],
      data: "0x12",
    },
  ];
  const settings = await transport(t, (req, res) => {
    assert.equal(req.method, "GET");
    assert.ok(req.url?.startsWith("/sql/db?sql="));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ rows: [payloads.shift()] }));
  });
  const reader = new PonderReader(settings, 2_000, new AbortController().signal);
  const head = await reader.head();
  assert.equal(head.kind, "ok");
  assert.equal(head.value.throughBlock, block);
  const target = await reader.checkpoint(block);
  assert.equal(target.kind, "ok");
  assert.equal(target.value.previousHash, null);
  const page = await reader.logs(target.value, none(), 2);
  assert.equal(page.kind, "ok");
  assert.deepEqual(page.value[0].topics, [hash, `0x${"01".repeat(32)}`]);
});

test("competing checkpoints at one height cannot share a cached log page", async (t) => {
  const requests = new Set<string>();
  const settings = await transport(t, (req, res) => {
    assert.ok(req.url);
    requests.add(req.url);
    res.end('{"rows":[]}');
  });
  const reader = new PonderReader(settings, 2_000, new AbortController().signal);
  for (const digit of ["a", "b"]) {
    const page = await reader.logs(
      {
        scopeId: settings.scopeId,
        generationId: settings.generationId,
        streamId: "local",
        fromBlock: block,
        throughBlock: block,
        throughHash: `0x${digit.repeat(64)}`,
        throughTimestamp: 100n,
        previousHash: null,
        logCount: 1,
        sourceCounts: { [factory]: 1 },
      },
      none(),
      2,
    );
    assert.deepEqual(page, ok([]));
  }
  assert.equal(requests.size, 2);
});

test("a failed subscription is torn down and a silent connection renewed with immediate catch-up", async (t) => {
  let subscriptions = 0;
  let reads = 0;
  const errors: ConsumerError[] = [];
  const settings = await transport(t, (req, res) => {
    if (req.url?.startsWith("/sql/live?")) {
      subscriptions++;
      if (subscriptions === 1) res.writeHead(503).end("backfill");
      else res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      return;
    }
    reads++;
    res.writeHead(200, { "content-type": "application/json" }).end('{"rows":[]}');
  });
  const consumer = startConsumer(settings, { renewalMs: 300, onError: (error) => errors.push(error) });
  try {
    await until(() => subscriptions >= 3 && reads >= 3);
    assert.ok(errors.some((error) => error.code === "PONDER_DISCONNECTED"));
    assert.ok(errors.some((error) => error.code === "HEAD_UNAVAILABLE"));
  } finally {
    assert.deepEqual(await consumer.stop(), ok(undefined));
  }
  assert.deepEqual(await consumer.reconcile(), err({ code: "STOPPED" }));
  const stopped = [subscriptions, reads];
  await delay(350);
  assert.deepEqual([subscriptions, reads], stopped);
});

test("duplicate live callbacks share one drain, shutdown fences late responses and unsubscribes", async (t) => {
  let live: ServerResponse | undefined;
  let closed = false;
  const reads: ServerResponse[] = [];
  const errors: ConsumerError[] = [];
  const settings = await transport(t, (req, res) => {
    if (req.url?.startsWith("/sql/live?")) {
      live = res;
      res.once("close", () => {
        closed = true;
      });
      res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    } else reads.push(res);
  });
  const consumer = startConsumer(settings, { onError: (error) => errors.push(error), readTimeoutMs: 2_000 });
  try {
    await until(() => !!live && reads.length === 1);
    const event = `data: ${JSON.stringify({ rows: [{ ...boundary, revision: "1" }] })}\n\n`;
    live?.write(event.repeat(5));
    const pending = consumer.reconcile();
    assert.equal(pending, consumer.reconcile());
    await delay(40);
    assert.equal(reads.length, 1);
    const stopped = consumer.stop();
    reads[0].end(JSON.stringify({ rows: [{ ...boundary, revision: "1" }] }));
    assert.deepEqual(await pending, err({ code: "STOPPED" }));
    assert.deepEqual(await stopped, ok(undefined));
    await until(() => closed);
    assert.deepEqual(errors, []);
  } finally {
    await consumer.stop();
  }
});

test("unabortable HTTP reads have bounded concurrency and a bounded shutdown deadline", async (t) => {
  const reads: ServerResponse[] = [];
  const errors: ConsumerError[] = [];
  const settings = await transport(t, (req, res) => {
    if (req.url?.startsWith("/sql/live?")) res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    else reads.push(res);
  });
  const consumer = startConsumer(settings, {
    onError: (error) => errors.push(error),
    readTimeoutMs: 50,
    shutdownMs: 50,
  });
  try {
    await until(() => reads.length === 2 && errors.filter((error) => error.code === "READ_TIMEOUT").length >= 2);
    assert.deepEqual(await consumer.reconcile(), err({ code: "READ_TIMEOUT" }));
    assert.equal(reads.length, 2);
    assert.deepEqual(await consumer.stop(), err({ code: "SHUTDOWN_TIMEOUT" }));
  } finally {
    for (const response of reads) response.end('{"rows":[]}');
    await consumer.stop();
  }
});

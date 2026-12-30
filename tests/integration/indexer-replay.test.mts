import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { createPublicClient, http } from "viem";
import { projectFusion, sumBacking } from "../../backend/src/assets/fusion.js";
import { indexedBasketHistory, readHistory } from "../../backend/src/indexing/history.js";
import { trimTraces } from "../../scripts/demo/chain-state.cts";
import { scopeId } from "../../scripts/indexer/anvil.mjs";
import { verifyBalances } from "../../scripts/indexer/balance-evidence.mjs";
import { requireOk, startAnvil, startFusion, startPonder } from "../../scripts/indexer/local.mjs";
import { startPostgres, type PostgresFixture } from "../../scripts/indexer/postgres.mjs";
import { capture, verifyReplay, type Reference } from "../../scripts/indexer/replay-evidence.mjs";
import { populate, type Fixture } from "../../scripts/indexer/replay-fixture.mjs";
import { auditRpc, backup } from "../../scripts/indexer/replay-recovery.mjs";

async function verifyHistory(pg: PostgresFixture, generationId: string, reference: Reference) {
  const pool = new Pool({ connectionString: pg.urls.fusion, connectionTimeoutMillis: 5_000 });
  const store = { pool, generationId, scopeId, signal: new AbortController().signal };
  try {
    const { number: block, hash } = reference.head;
    const history = requireOk(await readHistory(store, { block, hash }));
    assert.deepEqual(history.ledger, reference.ledger);
    assert.deepEqual(history.registry.native, []);
    assert.deepEqual(
      history.registry.deposits.map((row) => row.id),
      reference.raw
        .filter((row) => row.kind === "PortfolioCreated")
        .map((row) => row.eventId)
        .reverse(),
    );
    assert.deepEqual(history.marks, [], "No historical prices were observed");
    const { value } = history.registry.deposits[0];
    assert.equal(value.name.kind, "some");
    assert.equal(value.symbol.kind, "some");
    const checkpoint = { number: Number(block), hash, timestamp: history.timestamp };
    const execution = { kind: "source-chain" } as const;
    const fetchedAtMs = history.timestamp * 1000;
    const row = projectFusion({
      address: value.vault,
      name: value.name.value,
      symbol: value.symbol.value,
      creator: value.creator,
      deploymentId: value.factory,
      execution,
      fetchedAtMs,
      block: checkpoint,
      backing: sumBacking([undefined]),
    });
    assert.equal(row.extension.kind, "fusion");
    row.extension.factory = value.factory;
    const rendered = requireOk(
      await indexedBasketHistory(store, {
        checkpoint,
        execution,
        fetchedAtMs,
        enumeration: "complete",
        rows: [row],
      }),
    );
    const [market] = rendered.rows;
    assert.equal(market.extension.kind, "fusion");
    assert.equal(market.volume24h.status, "available");
    assert.deepEqual(market.extension.history?.points, []);
    const gap = { status: "unavailable", reason: "insufficient-history" };
    assert.deepEqual(market.extension.history?.sinceLaunch, gap);
    assert.deepEqual(market.returns["24h"], gap);
    assert.deepEqual(await readHistory(store, { block, hash: reference.checkpoints[0].throughHash }), {
      kind: "error",
      error: { code: "COVERAGE_GAP" },
    });
    return history;
  } finally {
    await pool.end();
  }
}

async function index(pg: PostgresFixture, rpc: string, fixture: Fixture, generationId: string, expected: Reference) {
  const relay = await auditRpc(rpc, expected.head);
  const started = Date.now();
  try {
    const ponder = await startPonder(fixture.sources, relay.url, pg.urls.ponder, generationId);
    try {
      const proof = await ponder.ready(expected.head.hash);
      const indexedMs = Date.now() - started;
      await verifyReplay(ponder, fixture, expected);
      const balances = await verifyBalances(ponder, rpc, expected.head, fixture.vaults);
      requireOk(await pg.publish(proof));
      const fusion = startFusion(pg.urls.fusion, ponder.sqlUrl, generationId);
      try {
        await fusion.received("caughtUp");
        await fusion.shutdown();
      } finally {
        await fusion.stop();
      }
      const history = await verifyHistory(pg, generationId, expected);
      assert.ok(relay.methods.eth_call && relay.methods.eth_getCode);
      return { indexedMs, proof, methods: relay.methods, history, balances };
    } finally {
      await ponder.stop();
    }
  } finally {
    await relay.stop();
  }
}

async function rejectGap(
  pg: PostgresFixture,
  rpc: string,
  fixture: Fixture,
  { head }: Reference,
  fault: "FACTORY_ANCHOR_MISMATCH" | "RECEIPT_UNAVAILABLE",
) {
  const missing = fault === "RECEIPT_UNAVAILABLE";
  const relay = await auditRpc(rpc, head, missing ? fixture.missing.hash : undefined);
  const generation = missing ? "gmissing" : "gchanged";
  try {
    const sources = structuredClone(fixture.sources);
    if (!missing) sources[0].anchorHash = head.hash;
    const candidate = await startPonder(sources, relay.url, pg.urls.ponder, generation);
    try {
      await candidate.failedWith(fault);
    } finally {
      await candidate.stop();
    }
    if (missing) {
      const pool = new Pool({ connectionString: pg.urls.ponder, connectionTimeoutMillis: 5_000 });
      try {
        const target = await pool.query("SELECT 1 FROM ponder_gmissing.checkpoint WHERE through_block >= $1", [
          fixture.missing.block,
        ]);
        assert.equal(target.rowCount, 0);
      } finally {
        await pool.end();
      }
    }
    return { fault, methods: relay.methods };
  } finally {
    await relay.stop();
  }
}

test("V5 retained receipts reproduce history after pruning, trace trimming and PostgreSQL restore", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "indexer-replay-"));
  const state = join(dir, "state.json");
  const services: { stop(): Promise<void> }[] = [];
  const databases: PostgresFixture[] = [];
  t.after(async () => {
    try {
      for (const service of services) await service.stop();
      for (const pg of databases) requireOk(await pg.stop());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const anvil = await startAnvil(state);
  services.push(anvil);
  const fixture = await populate(anvil.rpc);
  const first = await capture(fixture);
  assert.ok(first.head.number < 32n);
  const pg = requireOk(await startPostgres());
  databases.push(pg);
  const unpruned = await index(pg, anvil.rpc, fixture, "gref", first);
  const restore = backup(pg);
  t.diagnostic("Verified unpruned V5 history and saved PostgreSQL backup");

  // Keep the indexer offline longer than both the retained state window
  // and the volume window. Only the final deposit should count as recent.
  await fixture.advance();
  await assert.rejects(fixture.expiredBinding(), /BlockOutOfRangeError/);
  const latest = await capture(fixture);
  assert.deepEqual(latest.raw.slice(0, first.raw.length), first.raw);
  assert.ok(latest.head.number - first.head.number > 32n);
  assert.ok(latest.head.timestamp - first.head.timestamp > 86_400n);
  await anvil.stop();
  const trimmed = requireOk(trimTraces(state));
  assert.ok(trimmed.transactions > 0 && trimmed.before > trimmed.after);

  const restarted = await startAnvil(state);
  services.push(restarted);
  const client = createPublicClient({ transport: http(restarted.rpc), cacheTime: 0 });
  assert.equal((await client.getBlock()).hash, latest.head.hash);
  assert.equal((await client.getBlock({ blockNumber: first.head.number })).hash, first.head.hash);
  restore();
  assert.deepEqual(await verifyHistory(pg, "gref", first), unpruned.history);
  const changed = await rejectGap(pg, restarted.rpc, fixture, latest, "FACTORY_ANCHOR_MISMATCH");
  const missing = await rejectGap(pg, restarted.rpc, fixture, latest, "RECEIPT_UNAVAILABLE");
  assert.deepEqual(await verifyHistory(pg, "gref", first), unpruned.history);

  const resumed = await index(pg, restarted.rpc, fixture, "gref", latest);
  const fresh = requireOk(await startPostgres());
  databases.push(fresh);
  const rebuilt = await index(fresh, restarted.rpc, fixture, "gclean", latest);
  assert.ok(
    resumed.methods.eth_getTransactionReceipt < rebuilt.methods.eth_getTransactionReceipt,
    "A restored generation should resume after the finalized launch blocks",
  );
  assert.deepEqual(rebuilt.history, resumed.history);
  assert.deepEqual(rebuilt.balances, resumed.balances);
  assert.deepEqual(await verifyHistory(fresh, "gclean", first), unpruned.history);
  assert.equal((await client.getBlock()).hash, latest.head.hash);

  const evidence = {
    command: "npm run test:indexer:replay",
    chainId: 31337,
    retention: 32,
    trimmed,
    sources: fixture.sources,
    unpruned,
    changed,
    missing,
    resumed,
    rebuilt,
    historicalStateRequests: 0,
    orderedEvents: latest.raw,
    debts: latest.debts,
  };
  const json = JSON.stringify(
    evidence,
    (_, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value instanceof Map ? Object.fromEntries(value) : value,
    2,
  );
  assert.doesNotMatch(json, /postgres(?:ql)?:\/\/|lease_token|password/i);
  await mkdir("test-results/indexer-migration", { recursive: true });
  await writeFile("test-results/indexer-migration/replay.json", json + "\n");
  t.diagnostic(
    `Matched ${latest.raw.length} receipt logs and ${latest.checkpoints.length} checkpoints on both recoveries`,
  );
});

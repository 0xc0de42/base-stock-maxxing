import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { err, none, some, type Result } from "@fusion/catalog-contracts";
import { Interface, ZeroAddress } from "ethers";
import { Client, Pool } from "pg";
import type { Mark } from "../../backend/src/assets/basketPerformance.js";
import type { TradeLog } from "../../backend/src/assets/basketTrades.js";
import { readMarks } from "../../backend/src/indexing/marks.js";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { eventId, log } from "../../packages/indexer/src/creation.js";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { backup } from "../../scripts/indexer/replay-recovery.mjs";
import { exportMarks } from "../../scripts/indexer/valuation/export.mjs";
import { importMarks } from "../../scripts/indexer/valuation/import.mjs";
import {
  active,
  previous,
  v2,
  native,
  buyer,
  child,
  parent,
  token,
  separate,
  supply,
  start,
  day,
  scope,
  key,
  digest,
  populate,
} from "../helpers/indexer-history.mjs";
import { createChainTables } from "../helpers/indexer-tables.mjs";

function value<T, E>(result: Result<T, E>): T {
  if (result.kind === "error") assert.fail(JSON.stringify(result.error));
  return result.value;
}

const end = start + 7 * day;
const times = [
  start,
  start + 15,
  start + 30,
  end - day,
  end - 12 * 3600 - 301,
  end - 4 * 3600 - 300,
  end - 3500,
  end - 3600,
  end - 60,
  end,
];
const header = (number: number) => ({ number, hash: digest(number), timestamp: times[number - 1] });
const instance = digest(100);
const pin = digest(101);
const handoff = {
  scopeId: scope.scopeId,
  generationId: scope.generationId,
  head: header(times.length),
  scope: [
    instance,
    {
      kind: "fork",
      chainId: 31337,
      sourceChainId: 8453,
      instanceId: active + ":" + digest(1),
      forkBlock: { number: "0", hash: pin },
    },
    [active, previous, v2],
    1,
  ],
};
const scopeKey = JSON.stringify(handoff.scope);
const big = 10n ** 108n;

function mark(height: number, price: number | null): Mark {
  return {
    address: child,
    factory: active,
    method: "stored-route-spot-backing",
    backing: price === null ? none() : some({ n: String(BigInt(price) * big * 100_000_000n), d: String(big) }),
    basket: {
      block: { number: String(height), hash: digest(height) },
      supply: some(String(supply)),
      composition: "standard",
      executionLegs: 1,
      holdings: [
        {
          kind: "token",
          address: token,
          quantity: some("7"),
          targetBps: none(),
          valueUsdc: price === null ? none() : some(String(price * 100)),
          currentPercent: none(),
        },
      ],
      parents: [],
      exposure: [],
    },
  };
}

async function candidate(ponder: Client) {
  await createChainTables(ponder, "ponder_g4");
  for (const [factory, family, version] of [
    [active, "clanker-vault", 5],
    [previous, "clanker-vault", 5],
    [v2, "deposit", 2],
    [native, "native", 2],
  ]) {
    await ponder.query(
      "INSERT INTO ponder_g4.source VALUES ($1,$2,'local',$3,$4,$5,$3,31337,31337,1,1,NULL,$6,'fixture')",
      [...key, factory, family, version, digest(1)],
    );
    await ponder.query(
      `INSERT INTO ponder_g4.factory_binding VALUES
      ($1,$2,'local',$3,$4,$5,1,$6,$7,$8,$6,$6,$6,$9,$10,0,$11)`,
      [...key, factory, version, separate, digest(1), buyer, parent, factory === active ? 1 : null, instance, pin],
    );
  }
  for (const [i, time] of times.entries()) await populate(ponder, i + 1, time, []);
  const abi = new Interface([
    ...INDEX_FACTORY_ABI,
    ...INDEX_VAULT_ABI,
    "event Transfer(address indexed from,address indexed to,uint256 value)",
  ]);
  const tx = digest(456);
  const logs: TradeLog[] = [];
  async function emit(name: string, address: string, args: unknown[], index: number) {
    const event = abi.getEvent(name);
    assert(event);
    const entry = log.parse({ ...abi.encodeEventLog(event, args), address, removed: false, logIndex: index });
    const id = eventId(scope.scopeId, digest(1), tx, entry);
    await ponder.query(
      `INSERT INTO ponder_g4.event_log VALUES
      ($1,$2,'local',$3,$4,1,$5,$6,$7,0,$8,$9,$10,$11,$12)`,
      [...key, id, active, digest(1), start, tx, index, address, name, entry.topics, entry.data],
    );
    if (name !== "Transfer")
      logs.push({
        address,
        removed: false,
        topics: entry.topics,
        data: entry.data,
        blockNumber: 1,
        blockHash: digest(1),
        transactionHash: tx,
        index,
      });
    return id;
  }
  await emit("Transfer", child, [ZeroAddress, buyer, supply], 0);
  const seed = await emit("Deposited", child, [buyer, supply, 7, [7]], 1);
  const creation = await emit("PortfolioCreated", active, [buyer, child, child, supply, 7], 2);
  await ponder.query(`UPDATE ponder_g4.checkpoint SET log_count=3,source_counts=$1 WHERE through_block=1`, [
    { [active]: 3, [previous]: 0, [native]: 0, [v2]: 0 },
  ]);
  await ponder.query(
    `INSERT INTO ponder_g4.portfolio VALUES
    ($1,$2,'local',$3,$4,$4,$5,$3,$6,$7,$8,7,NULL,NULL,1,true)`,
    [...key, child, active, buyer, creation, seed, supply],
  );
  await ponder.query(
    `INSERT INTO ponder_g4.vault_binding VALUES
    ($1,$2,'local',$3,5,$4,1,$5,$6,$7,$8,$9,NULL,0,0,0)`,
    [...key, active, separate, digest(1), child, creation, parent, [token]],
  );
  await ponder.query(`GRANT USAGE ON SCHEMA ponder_g4 TO migrator;
    GRANT SELECT ON ponder_g4.source,ponder_g4.factory_binding,ponder_g4.vault_binding,ponder_g4.portfolio,
      ponder_g4.stream_head,ponder_g4.checkpoint,ponder_g4.event_log TO migrator`);
  return logs;
}

test("offline valuation handoff binds WAL observations to an inactive PostgreSQL generation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "fusion-marks-"));
  const dbFile = join(dir, "journal.sqlite");
  const db = new DatabaseSync(dbFile);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE history(scope TEXT,height INTEGER,payload TEXT,PRIMARY KEY(scope,height)) STRICT;
    CREATE TABLE clanker(token TEXT);
    INSERT INTO clanker VALUES ('unrelated-legacy-launch');
    INSERT INTO history VALUES ('[]',100,'excluded-scope');`);
  const fixture = value(await startPostgres());
  const ponder = new Client({ connectionString: fixture.urls.ponder });
  const migrator = new Client({ connectionString: fixture.urls.migrator });
  let closed = false;
  t.after(async () => {
    try {
      if (!closed) await Promise.all([ponder.end(), migrator.end()]);
    } finally {
      value(await fixture.stop());
    }
  });
  await Promise.all([ponder.connect(), migrator.connect()]);
  const logs = await candidate(ponder);
  const selection = join(dir, "handoff.json");
  await writeFile(selection, JSON.stringify(handoff));
  const make = (height: number, price: number | null) => ({
    head: header(height),
    start: height === 10 ? 9 : height,
    logs: height === 1 ? logs : [],
    blocks: height === 1 ? [header(1)] : [],
    marks: [mark(height, price)],
  });
  const save = (row: ReturnType<typeof make>) =>
    db.prepare("INSERT OR REPLACE INTO history VALUES (?,?,?)").run(scopeKey, row.head.number, JSON.stringify(row));
  const prices = [10, null, null, 12, 14, 15, 17, 18];
  prices.forEach((p, i) => save(make(i + 1, p)));
  const collect = async (name: string) => {
    const path = join(dir, name);
    const result = value(await exportMarks(dbFile, selection, path));
    const archive = join(path, "marks.ndjson");
    return { archive, ...result, run: () => importMarks(archive, selection, result.sha256, fixture.urls.migrator) };
  };
  const count = async () => (await migrator.query("SELECT 1 FROM fusion_app.valuation_mark")).rowCount;

  await t.test(
    "invalid legacy scope, intervals, headers, logs, fractions and vault bindings stay quarantined",
    async () => {
      await writeFile(
        selection,
        JSON.stringify({ ...handoff, scope: [instance, handoff.scope[1], [active, v2, previous], 1] }),
      );
      assert.deepEqual(await exportMarks(dbFile, selection, join(dir, "wrong")), err({ code: "SCOPE_MISMATCH" }));
      await writeFile(selection, JSON.stringify(handoff));
      const cases: [string, (w: ReturnType<typeof make>) => void][] = [
        ["interval", (w) => w.start++],
        ["timestamp", (w) => w.head.timestamp++],
        [
          "log",
          (w) => {
            w.logs[0].blockHash = digest(7);
          },
        ],
        [
          "missing-seed",
          (w) => {
            w.logs.shift();
          },
        ],
        [
          "backing",
          (w) => {
            w.marks[0].backing = some({ n: "3", d: "0" });
          },
        ],
        [
          "factory",
          (w) => {
            w.marks[0].factory = previous;
          },
        ],
        [
          "duplicate",
          (w) => {
            w.marks.push(w.marks[0]);
          },
        ],
        [
          "basket",
          (w) => {
            w.marks[0].basket.block.hash = digest(2);
          },
        ],
      ];
      for (const [label, change] of cases) {
        const bad = structuredClone(make(1, 10));
        change(bad);
        save(bad);
        const output = join(dir, label);
        assert.equal((await exportMarks(dbFile, selection, output)).kind, "error", label);
        await assert.rejects(stat(join(output, "marks.ndjson")), { code: "ENOENT" });
      }
      save(make(1, 10));
    },
  );

  db.exec("BEGIN IMMEDIATE");
  save(make(10, 36));
  const first = await collect("initial");
  assert.equal(first.marks, 8);
  assert.equal(first.events, 2);
  assert.equal(first.excludedScopes, 1);
  assert((await stat(dbFile + "-wal")).size > 0);
  const content = await readFile(first.archive, "utf8");
  assert.equal(createHash("sha256").update(content).digest("hex"), first.sha256);
  assert.doesNotMatch(content, /unrelated-legacy-launch|excluded-scope|transactionHash|topics/);
  assert.equal((await stat(first.archive)).mode & 0o777, 0o600);
  db.exec("COMMIT");

  await t.test(
    "a writer with pending changes prevents import without granting write access to the migrator",
    async () => {
      await assert.rejects(migrator.query("UPDATE ponder_g4.checkpoint SET log_count=0"), { code: "42501" });
      await ponder.query("BEGIN");
      try {
        await ponder.query("UPDATE ponder_g4.stream_head SET revision=revision+1");
        assert.deepEqual(await first.run(), err({ code: "ACTIVE_SCOPE" }));
      } finally {
        await ponder.query("ROLLBACK");
      }
      assert.equal(await count(), 0);
    },
  );

  await t.test("a changed fork, broken checkpoint link or bad digest rolls back the whole batch", async () => {
    await ponder.query("UPDATE ponder_g4.factory_binding SET fork_instance=$1", [digest(102)]);
    assert.deepEqual(await first.run(), err({ code: "BINDING_MISMATCH" }));
    await ponder.query("UPDATE ponder_g4.factory_binding SET fork_instance=$1", [instance]);
    await ponder.query("UPDATE ponder_g4.checkpoint SET previous_hash=$1 WHERE through_block=6", [digest(99)]);
    assert.deepEqual(await first.run(), err({ code: "CHECKPOINT_MISMATCH" }));
    await ponder.query("UPDATE ponder_g4.checkpoint SET previous_hash=$1 WHERE through_block=6", [digest(5)]);
    assert.deepEqual(
      await importMarks(first.archive, selection, "0".repeat(64), fixture.urls.migrator),
      err({ code: "INVALID_ARCHIVE" }),
    );
    assert.equal(await count(), 0);
  });

  await t.test(
    "a valid ABI event on a different transaction and altered stored quantities fail canonical comparison",
    async () => {
      const replaced = structuredClone(make(1, 10));
      replaced.logs.forEach((l) => (l.transactionHash = digest(111)));
      save(replaced);
      assert.deepEqual(await (await collect("event")).run(), err({ code: "EVENT_MISMATCH" }));
      save(make(1, 10));
      const bad = make(10, 36);
      bad.marks[0].basket.holdings[0].quantity = some("9");
      save(bad);
      assert.deepEqual(
        await (await collect("amount")).run(),
        err({ code: "INVALID_BASKET", height: 10, vault: child }),
      );
      save(make(10, 36));
      assert.equal(await count(), 0);
    },
  );

  const initial = value(await first.run());
  assert.equal(initial.changes.inserted, 8);
  assert.equal(initial.vaults[0].partial, 2);
  assert.equal(initial.vaults[0].unsampledBlocks, 2);
  assert.equal(value(await first.run()).changes.unchanged, 8);
  await t.test("a declared restored instance still needs the sealed pin and quiet head", async () => {
    const restoredInstance = digest(102);
    await writeFile(selection, JSON.stringify({ ...handoff, restoredInstance }));
    await ponder.query("UPDATE ponder_g4.factory_binding SET fork_instance=$1", [restoredInstance]);
    assert.equal(value(await first.run()).changes.unchanged, 8);
    await ponder.query("UPDATE ponder_g4.factory_binding SET pin_hash=$1", [digest(600)]);
    assert.deepEqual(await first.run(), err({ code: "BINDING_MISMATCH" }));
    await ponder.query("UPDATE ponder_g4.factory_binding SET pin_hash=$1", [pin]);
    await ponder.query("UPDATE ponder_g4.stream_head SET through_hash=$1", [digest(800)]);
    assert.deepEqual(await first.run(), err({ code: "CHECKPOINT_MISMATCH" }));
    await ponder.query("UPDATE ponder_g4.stream_head SET through_hash=$1", [handoff.head.hash]);
    await ponder.query("UPDATE ponder_g4.factory_binding SET fork_instance=$1", [instance]);
    await writeFile(selection, JSON.stringify(handoff));
  });
  save(make(2, 0));
  const final = await collect("final");
  const report = value(await final.run());
  assert.deepEqual(report.changes, { inserted: 1, improved: 1, retainedComplete: 0, unchanged: 7 });
  assert.equal(report.vaults[0].partial, 1);
  assert.equal(report.vaults[0].unsampledBlocks, 1);
  assert.equal(report.vaults[0].chartPoints, 7);
  assert.deepEqual(report.vaults[0].first, some({ number: "1", hash: digest(1) }));
  assert.deepEqual(report.vaults[0].returns, {
    "1h": "100.0",
    "4h": "140.0",
    "12h": { status: "unavailable", reason: "insufficient-history" },
    "24h": "200.0",
    "7d": "260.0",
    sinceLaunch: "260.0",
  });
  assert.equal(value(await final.run()).changes.unchanged, 9);
  assert.deepEqual(await first.run(), err({ code: "READBACK_MISMATCH" }));
  save(make(2, null));
  assert.equal(value(await (await collect("partial")).run()).changes.retainedComplete, 1);
  save(make(10, 37));
  const conflicting = await collect("conflicting");
  assert.deepEqual(await conflicting.run(), err({ code: "OBSERVATION_CONFLICT", height: 10, vault: child }));
  const quarantined = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/register.mjs",
      "scripts/indexer/valuation/import.mts",
      conflicting.archive,
      selection,
      conflicting.sha256,
    ],
    {
      env: { PATH: process.env.PATH, MIGRATOR_DATABASE_URL: fixture.urls.migrator },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(quarantined.status, 1);
  assert.equal(quarantined.stdout, "");
  assert.deepEqual(JSON.parse(quarantined.stderr), {
    status: "quarantined",
    code: "OBSERVATION_CONFLICT",
    height: 10,
    vault: child,
  });
  assert.equal(await count(), 9);
  for (const table of ["fusion_app.token_enrichment", "fusion_app.token_route", "chain_ops.route_check"])
    assert.equal((await migrator.query("SELECT 1 FROM " + table)).rowCount, 0);
  assert.equal((await ponder.query("SELECT 1 FROM ponder_g4.event_log")).rowCount, 3);
  assert.equal((await ponder.query("SELECT 1 FROM ponder_g4.clanker_launch")).rowCount, 0);

  await t.test("the inactive PostgreSQL backup restores grants and marks with identical audit results", async () => {
    await Promise.all([ponder.end(), migrator.end()]);
    closed = true;
    const restore = backup(fixture);
    restore();
    const restored = value(await final.run());
    assert.equal(restored.changes.unchanged, report.marks);
    assert.deepEqual(restored.vaults, report.vaults);
  });

  await t.test(
    "published API reader retains exact unreduced fractions, zero, partial data and gaps, and closes import",
    async () => {
      value(
        await fixture.publish({
          schema: "ponder_g4",
          throughBlock: 10n,
          throughHash: digest(10),
          scopeId: scope.scopeId,
          generationId: scope.generationId,
        }),
      );
      assert.deepEqual(await final.run(), err({ code: "ACTIVE_SCOPE" }));
      await writeFile(selection, JSON.stringify({ ...handoff, generationId: "g5" }));
      assert.deepEqual(await final.run(), err({ code: "ACTIVE_SCOPE" }));
      const pool = new Pool({ connectionString: fixture.urls.fusion });
      const client = await pool.connect();
      try {
        const samples = value(await readMarks(client, scope, 10n, [child]));
        assert.deepEqual(
          samples.map((s) => s.mark.basket.block.number),
          ["1", "2", "3", "4", "5", "6", "7", "8", "10"],
        );
        assert.deepEqual(samples[0].mark, mark(1, 10));
        assert.deepEqual(samples[1].mark, mark(2, 0));
        assert.deepEqual(samples[2].mark, mark(3, null));
        assert.deepEqual(samples.at(-1)?.mark, mark(10, 36));
      } finally {
        client.release();
        await pool.end();
      }
    },
  );
});

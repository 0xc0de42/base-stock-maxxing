import assert from "node:assert/strict";
import { test } from "node:test";
import { err, none, ok, some, type Result } from "@fusion/catalog-contracts";
import { Interface, toBeHex } from "ethers";
import { Client, Pool } from "pg";
import { accountTrades, type TradeLog } from "../../backend/src/assets/basketTrades.js";
import { projectFusion, type FusionCollection } from "../../backend/src/assets/fusion.js";
import type { Mark } from "../../backend/src/assets/basketPerformance.js";
import { commitPage, reconcileCursor } from "../../backend/src/indexing/cursor.js";
import { indexedBasketHistory, readHistory } from "../../backend/src/indexing/history.js";
import { saveMarks } from "../../backend/src/indexing/marks.js";
import { address as logAddressSchema, hash, type EventLog, type Page } from "../../backend/src/indexing/model.js";
import { readRegistry, depositQuery, nativeQuery } from "../../backend/src/indexing/registry.js";
import { volumeQuery } from "../../backend/src/indexing/volume.js";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { eventId, log } from "../../packages/indexer/src/creation.js";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { createChainTables } from "../helpers/indexer-tables.mjs";

function requireOk<T, E>(result: Result<T, E>): T {
  if (result.kind === "error") assert.fail(JSON.stringify(result.error));
  return result.value;
}
const abi = new Interface([
  ...INDEX_FACTORY_ABI,
  ...INDEX_VAULT_ABI,
  "event CashReinvested(address indexed operator,uint256 proportionalShares,uint256 spentQuote,uint256[] amounts)",
  "event PortfolioLaunched(address indexed creator,address indexed vault,address indexed token,bytes32 poolId,uint256 outstandingSupply,uint256 creatorShares,bytes32 venue)",
]);
const scope = { scopeId: "dev:history", generationId: "g4", streamId: "local" } as const;
const key = [scope.scopeId, scope.generationId];
const [active, previous, v2, native, child, parent, legacy, buyer, separate, token, older] = Array.from(
  { length: 11 },
  (_, i) => toBeHex(i + 1, 20),
);
const digest = (n: number) => hash.parse(toBeHex(n, 32));
const supply = 100n * 10n ** 18n;
const start = 1_800_000_000;
const day = 86400;
const factoryOf = (vault: string) =>
  vault === legacy ? v2 : vault === older ? previous : vault === separate ? native : active;
type Trade = [
  kind: "Deposited" | "Redeemed" | "CashReinvested" | "PortfolioCreated" | "PortfolioLaunched",
  vault: string,
  holder: string,
  amount: number,
];
const launch = (vault: string, amount: number): Trade[] => [
  ["Deposited", vault, buyer, amount],
  ["PortfolioCreated", vault, buyer, amount],
];

async function populate(ponder: Client, height: number, at: number, txs: Trade[][], salt = 0): Promise<Page> {
  const blockHash = digest(height + salt);
  const common = [...key, height, blockHash, at];
  const sourceCounts: Record<string, number> = { [active]: 0, [previous]: 0, [v2]: 0, [native]: 0 };
  const logs: EventLog[] = [];
  for (const [transactionIndex, tx] of txs.entries()) {
    const transactionHash = digest((height + salt) * 100 + transactionIndex);
    for (const [kind, vault, holder, amount] of tx) {
      const fragment = abi.getEvent(kind);
      assert(fragment);
      const sourceId = factoryOf(vault);
      sourceCounts[sourceId]++;
      const args =
        kind === "PortfolioCreated"
          ? [holder, vault, vault, supply, amount]
          : kind === "PortfolioLaunched"
            ? [holder, vault, token, digest(12), 100, 2, digest(13)]
            : [holder, supply, amount, [1]];
      const entry = log.parse({
        ...abi.encodeEventLog(fragment, args),
        removed: false,
        logIndex: logs.length,
        address: kind === "PortfolioCreated" || kind === "PortfolioLaunched" ? sourceId : vault,
      });
      const id = eventId(scope.scopeId, blockHash, transactionHash, entry);
      const event: EventLog = {
        ...scope,
        kind,
        eventId: id,
        sourceId: logAddressSchema.parse(sourceId),
        blockNumber: BigInt(height),
        blockTimestamp: BigInt(at),
        blockHash,
        transactionIndex,
        transactionHash,
        logIndex: entry.logIndex,
        topics: entry.topics,
        data: entry.data,
        emitter: entry.address,
      };
      await ponder.query(
        "INSERT INTO ponder_g4.event_log VALUES ($1,$2,'local',$6,$7,$3,$4,$5,$8,$9,$10,$11,$12,$13,$14)",
        [
          ...common,
          id,
          sourceId,
          transactionHash,
          transactionIndex,
          entry.logIndex,
          entry.address,
          kind,
          entry.topics,
          entry.data,
        ],
      );
      if (kind === "PortfolioCreated") {
        const seed = logs.find((l) => l.emitter === vault && l.kind === "Deposited");
        assert(seed);
        const isolated = txs.flat().filter(([, emitter]) => emitter === vault).length === 2;
        await ponder.query(
          "INSERT INTO ponder_g4.portfolio VALUES ($1,$2,'local',$3,$4,$4,$5,$3,$6,$7,$8,$9,NULL,NULL,$10,$11)",
          [...key, vault, sourceId, holder, id, seed.eventId, supply, amount, height, isolated],
        );
      } else if (kind === "PortfolioLaunched") {
        await ponder.query(
          "INSERT INTO ponder_g4.native_registration VALUES ($1,$2,'local',$3,$4,$5,$6,$7,$8,100,2,$9)",
          [...key, id, native, holder, vault, token, digest(12), digest(13)],
        );
      } else {
        await ponder.query("INSERT INTO ponder_g4.settlement VALUES ($1,$2,'local',$3,$4,$5,$6,$7,$8,ARRAY[1])", [
          ...key,
          id,
          vault,
          kind,
          holder,
          supply,
          amount,
        ]);
      }
      logs.push(event);
    }
  }
  const previousHash =
    height === 1
      ? null
      : hash.parse(
          (await ponder.query("SELECT through_hash FROM ponder_g4.checkpoint WHERE through_block=$1", [height - 1]))
            .rows[0].through_hash,
        );
  await ponder.query("INSERT INTO ponder_g4.checkpoint VALUES ($1,$2,'local',$3,$3,$4,$5,$6,$7,$8)", [
    ...common,
    previousHash,
    logs.length,
    sourceCounts,
  ]);
  await ponder.query(
    `INSERT INTO ponder_g4.stream_head VALUES ($1,$2,'local',1,$3,$4,$3)
    ON CONFLICT (scope_id,generation_id,stream_id) DO UPDATE SET through_block=$3,through_hash=$4,revision=$3`,
    [...key, height, blockHash],
  );
  return {
    logs,
    partial: none(),
    target: {
      ...scope,
      fromBlock: BigInt(height),
      throughBlock: BigInt(height),
      throughHash: blockHash,
      throughTimestamp: BigInt(at),
      previousHash,
      logCount: logs.length,
      sourceCounts,
    },
  };
}

function replay(pages: Page[]) {
  const times = new Map<number, number>();
  const trades: TradeLog[] = [];
  let endMs = 0;
  for (const { target, logs } of pages) {
    endMs = Number(target.throughTimestamp) * 1000;
    times.set(Number(target.throughBlock), endMs);
    for (const entry of logs)
      if (entry.kind !== "PortfolioLaunched")
        trades.push({
          index: entry.logIndex,
          address: entry.emitter,
          blockHash: entry.blockHash,
          blockNumber: Number(entry.blockNumber),
          transactionHash: entry.transactionHash,
          removed: false,
          data: entry.data,
          topics: entry.topics,
        });
  }
  return accountTrades(trades, new Set([active, previous, v2]), times, endMs);
}

function sample(height: number, at: number, price: number, vault = parent) {
  const block = { number: height, hash: digest(height), timestamp: at };
  const large = 10n ** 100n;
  const mark: Mark = {
    address: vault,
    factory: active,
    method: "stored-route-spot-backing",
    basket: {
      block: { number: String(height), hash: block.hash },
      composition: "standard",
      executionLegs: 1,
      supply: some(String(supply)),
      holdings: [
        {
          kind: "token",
          address: token,
          quantity: some("1"),
          valueUsdc: none(),
          currentPercent: none(),
          targetBps: none(),
        },
      ],
      exposure: [],
      parents: [],
    },
    backing: some({ n: String(large * BigInt(price) * 100_000_000n), d: String(large) }),
  };
  return { block, mark };
}

test("canonical PostgreSQL history agrees with complete replay and preserves observed marks", async (t) => {
  const fixture = requireOk(await startPostgres());
  const ponder = new Client({ connectionString: fixture.urls.ponder });
  const pool = new Pool({ connectionString: fixture.urls.fusion });
  const reader = new Client({ connectionString: fixture.urls.chain_reader });
  const migrator = new Client({ connectionString: fixture.urls.migrator });
  t.after(async () => {
    try {
      await Promise.all([ponder.end(), reader.end(), migrator.end(), pool.end()]);
    } finally {
      requireOk(await fixture.stop());
    }
  });
  await Promise.all([ponder.connect(), reader.connect(), migrator.connect()]);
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
  }
  const first = await populate(ponder, 1, start, [
    launch(child, 2),
    [["Deposited", child, buyer, 1]],
    launch(older, 7),
  ]);
  requireOk(
    await fixture.publish({
      scopeId: scope.scopeId,
      generationId: scope.generationId,
      schema: "ponder_g4",
      throughBlock: 1n,
      throughHash: digest(1),
    }),
  );
  const store = { ...scope, pool, runtimeGeneration: "ab".repeat(32), signal: new AbortController().signal };
  const pages: Page[] = [];
  const anchor = (height: number, salt = 0) => ({ block: BigInt(height), hash: digest(height + salt) });
  const current = async (page: Page) => {
    const head = { ...page.target, fromBlock: 1n, revision: page.target.throughBlock };
    return requireOk(await reconcileCursor(store, head, async () => ok(head)));
  };
  async function advance(page: Page) {
    const cursor = await current(page);
    requireOk(await commitPage(store, cursor, page));
    pages.push(page);
    const { throughBlock: block, throughHash: hash } = page.target;
    const observed = await readHistory(store, { block, hash });
    assert.deepEqual(observed.kind === "error" ? observed : ok(observed.value.ledger), replay(pages));
  }
  async function observe(height: number, at: number, price: number, vault = parent) {
    const { block, mark } = sample(height, at, price, vault);
    await reader.query(
      `INSERT INTO chain_ops.verified_head
        (scope_id,runtime_generation,block_number,block_hash,verified_at,expires_at,generation_id,
         chain_id,profile,instance_id,deployment_hash,manifest_hash,factory,executor,block_timestamp)
       VALUES ($1,$2,$3,$4,now(),now()+interval '1 minute',$5,31337,'fixture',$6,$6,$6,$7,$8,$9)
       ON CONFLICT (scope_id,generation_id) DO UPDATE SET block_number=$3,block_hash=$4,block_timestamp=$9`,
      [scope.scopeId, store.runtimeGeneration, height, block.hash, scope.generationId, digest(1), active, buyer, at],
    );
    requireOk(await saveMarks(store, block, [mark]));
    requireOk(await saveMarks(store, block, [{ ...mark, backing: none() }]));
    return mark;
  }
  const execution = { kind: "source-chain" } as const;
  const collection = (address: string, block = sample(4, start + day + 1, 11).block): FusionCollection => {
    const row = projectFusion({
      address,
      name: "Basket",
      symbol: "B",
      creator: buyer,
      supply,
      execution,
      block,
      fetchedAtMs: block.timestamp * 1000,
      deploymentId: active,
      backing: { amount: 1_100_000_000n, valued: 1, total: 1 },
    });
    assert.equal(row.extension.kind, "fusion");
    row.extension.factory = active;
    return { execution, checkpoint: block, enumeration: "complete", rows: [row], fetchedAtMs: block.timestamp * 1000 };
  };
  await t.test(
    "source counts include idle factories and a conflicting seed or isolation proof blocks the drain",
    async () => {
      const initial = await current(first);
      const wrong = { ...first.target.sourceCounts, [native]: 1, [active]: 2 };
      await ponder.query("UPDATE ponder_g4.checkpoint SET source_counts=$1", [wrong]);
      assert.deepEqual(
        await commitPage(store, initial, { ...first, target: { ...first.target, sourceCounts: wrong } }),
        err({ code: "COVERAGE_GAP" }),
      );
      await ponder.query("UPDATE ponder_g4.checkpoint SET source_counts=$1", [first.target.sourceCounts]);
      await ponder.query("UPDATE ponder_g4.portfolio SET isolated=true WHERE vault=$1", [child]);
      assert.deepEqual(await commitPage(store, initial, first), err({ code: "INVALID_TRADE_HISTORY" }));
      await ponder.query("UPDATE ponder_g4.portfolio SET isolated=false,initial_spend=1 WHERE vault=$1", [child]);
      assert.deepEqual(await commitPage(store, initial, first), err({ code: "INVALID_TRADE_HISTORY" }));
      await ponder.query("UPDATE ponder_g4.portfolio SET initial_spend=2 WHERE vault=$1", [child]);
      await advance(first);
      await observe(1, start, 9, child);
      assert.equal(requireOk(await readHistory(store, anchor(1))).ledger.launches.get(child)?.isolated, false);
    },
  );
  await t.test(
    "marks lead Ponder, exact fractions survive partial samples, native shares stay out of volume",
    async () => {
      const mark = await observe(2, start + 1, 10);
      assert.deepEqual(await readHistory(store, anchor(2)), err({ code: "COVERAGE_GAP" }));
      assert.deepEqual(
        await saveMarks({ ...store, runtimeGeneration: "cd".repeat(32) }, sample(2, start + 1, 10).block, [mark]),
        err({ code: "HEAD_UNAVAILABLE" }),
      );
      assert.deepEqual(
        await saveMarks({ ...store, generationId: "other" }, sample(2, start + 1, 10).block, [mark]),
        err({ code: "HEAD_UNAVAILABLE" }),
      );
      assert.deepEqual(
        await saveMarks(store, { ...sample(2, start + 1, 10).block, timestamp: start + 2 }, [mark]),
        err({ code: "HEAD_UNAVAILABLE" }),
      );
      await advance(
        await populate(ponder, 2, start + 1, [
          [["Deposited", child, parent, 40], ...launch(parent, 100)],
          launch(legacy, 3),
          [["PortfolioLaunched", separate, buyer, 2]],
        ]),
      );
      const history = requireOk(await readHistory(store, anchor(2), [parent]));
      assert.equal(history.ledger.platform, 113n);
      assert.deepEqual(history.marks, [{ mark, atMs: (start + 1) * 1000 }]);
      assert.equal(history.registry.native[0].value.token, token);
      assert.equal(history.registry.native[0].value.vault, separate);
      assert.equal(history.ledger.launches.has(separate), false);
      assert.deepEqual(
        history.registry.deposits.map((d) => d.value.vault),
        [legacy, parent, older, child],
      );
      assert.deepEqual(await readHistory(store, anchor(2), [buyer]), err({ code: "COVERAGE_GAP" }));
    },
  );
  await t.test(
    "the open lower bound, repeated parents, internal buys, direct sales and V2 zero proceeds match replay",
    async () => {
      await advance(
        await populate(ponder, 3, start + day, [
          [
            ["Deposited", child, parent, 4],
            ["CashReinvested", parent, buyer, 6],
            ["Deposited", child, parent, 8],
            ["Deposited", parent, buyer, 12],
          ],
          [
            ["Redeemed", child, parent, 2],
            ["Redeemed", parent, buyer, 6],
          ],
          [["Redeemed", legacy, buyer, 0]],
        ]),
      );
      const result = requireOk(await readHistory(store, anchor(3)));
      assert.equal(result.ledger.platform, 121n);
      assert.deepEqual(result.ledger.baskets.get(child), { direct: 0n, nested: 50n, internal: 4n });
      assert.deepEqual(result.ledger.baskets.get(parent), { direct: 118n, nested: 0n, internal: 6n });
      assert.equal(result.ledger.launches.get(child)?.isolated, false);
      assert.equal(requireOk(await readHistory(store, anchor(2))).ledger.platform, 113n);
      await advance(await populate(ponder, 4, start + day + 1, []));
      assert.equal(requireOk(await readHistory(store, anchor(4))).ledger.platform, 18n);
      await ponder.query("UPDATE ponder_g4.event_log SET block_hash=$1 WHERE block_number=3 AND log_index=1", [
        digest(99),
      ]);
      assert.deepEqual(await readHistory(store, anchor(4)), err({ code: "COVERAGE_GAP" }));
      await ponder.query("UPDATE ponder_g4.event_log SET block_hash=$1 WHERE block_number=3 AND log_index=1", [
        digest(3),
      ]);
      await ponder.query("UPDATE ponder_g4.portfolio SET seed_event_id=$1 WHERE vault=$2", [digest(99), older]);
      assert.deepEqual(await readRegistry(store, anchor(4)), err({ code: "COVERAGE_GAP" }));
      await ponder.query("UPDATE ponder_g4.portfolio SET seed_event_id=$1 WHERE vault=$2", [
        first.logs[3].eventId,
        older,
      ]);
    },
  );

  await t.test(
    "missing price observations leave gaps, exact marks supply the baselines and complete charts",
    async () => {
      const block = sample(4, start + day + 1, 11).block;
      const missing = requireOk(await indexedBasketHistory(store, collection(parent)));
      assert.equal(missing.rows[0].returns["24h"].status, "unavailable");
      await observe(4, block.timestamp, 11);
      await observe(4, block.timestamp, 11, child);
      const present = requireOk(await indexedBasketHistory(store, collection(parent))).rows[0];
      const daily = present.returns["24h"];
      assert.equal(daily.status, "available");
      assert.equal(daily.value.amount, "10.0");
      assert.equal(present.returns["1h"].status, "unavailable");
      assert.equal(present.extension.kind, "fusion");
      assert.deepEqual(
        present.extension.history?.points.map((p) => p.navPerShareUsdc),
        ["10.0", "11.0"],
      );
      assert.equal(present.extension.history?.sinceLaunch.status, "available");
      const other = requireOk(await indexedBasketHistory(store, collection(child))).rows[0];
      assert.equal(other.extension.kind, "fusion");
      assert.equal(other.extension.history?.sinceLaunch.status, "unavailable");
    },
  );
  await t.test(
    "contradictory or incomplete transaction groups leave no effects; replacement replay starts from the prior anchor",
    async () => {
      async function removeTip() {
        for (const table of ["settlement", "event_log", "checkpoint"]) {
          const clause =
            table === "settlement"
              ? "event_id IN (SELECT event_id FROM ponder_g4.event_log WHERE block_number=5)"
              : table === "event_log"
                ? "block_number=5"
                : "through_block=5";
          await ponder.query(`DELETE FROM ponder_g4.${table} WHERE ${clause}`);
        }
      }
      for (const invalid of [
        [["Deposited", child, parent, 7]],
        [
          ["Redeemed", child, parent, 7],
          ["Deposited", parent, buyer, 9],
        ],
        [
          ["Deposited", child, legacy, 7],
          ["Deposited", legacy, buyer, 9],
        ],
      ] satisfies Trade[][]) {
        const page = await populate(ponder, 5, start + day + 2, [invalid]);
        assert.deepEqual(await commitPage(store, await current(page), page), err({ code: "INVALID_TRADE_HISTORY" }));
        assert.equal(
          (await pool.query("SELECT * FROM fusion_app.trade_contribution WHERE block_number=5")).rowCount,
          0,
        );
        await removeTip();
      }
      await advance(await populate(ponder, 5, start + day + 2, [[["Deposited", child, buyer, 23]]]));
      await observe(5, start + day + 2, 12);
      assert.equal(requireOk(await readHistory(store, anchor(5))).ledger.platform, 41n);
      await removeTip();
      pages.pop();
      const replacement = await populate(ponder, 5, start + day + 2, [[["Deposited", child, buyer, 3]]], 100);
      assert.deepEqual(await readHistory(store, anchor(5)), err({ code: "COVERAGE_GAP" }));
      await advance(replacement);
      const result = requireOk(await readHistory(store, anchor(5, 100)));
      assert.equal(result.ledger.platform, 21n);
      assert.equal(
        result.marks.some((m) => m.mark.basket.block.number === "5"),
        false,
      );
      assert.deepEqual(
        (await pool.query("SELECT quote FROM fusion_app.trade_contribution WHERE block_number=5")).rows,
        [{ quote: "3" }],
      );
    },
  );
  await t.test(
    "a regressed clock reports unavailable volume, and a fully covered inactive window has zero volume",
    async () => {
      await advance(await populate(ponder, 6, start + day, []));
      assert.deepEqual(await readHistory(store, anchor(6)), err({ code: "CLOCK_REGRESSION" }));
      const end = start + 1 + 7 * day;
      const inputs = [
        [7, end - day, 12],
        [8, end - 12 * 3600 - 301, 13],
        [9, end - 4 * 3600 - 300, 14],
        [10, end - 3500, 99],
        [11, end - 3600, 15],
        [12, end, 18],
      ];
      for (const [height, time, price] of inputs) {
        await advance(await populate(ponder, height, time, []));
        await observe(height, time, price);
      }
      const quiet = requireOk(await readHistory(store, anchor(12)));
      assert.equal(quiet.ledger.platform, 0n);
      assert.deepEqual(quiet.ledger.baskets.get(parent), { direct: 0n, nested: 0n, internal: 0n });
      const result = requireOk(await indexedBasketHistory(store, collection(parent, sample(12, end, 18).block)))
        .rows[0];
      assert.equal(result.extension.kind, "fusion");
      const chart = result.extension.history;
      assert(chart);
      assert.equal(chart.return7d.status, "available");
      assert.equal(chart.return7d.value.amount, "80.0");
      assert.equal(result.returns["1h"].status, "available");
      assert.equal(result.returns["4h"].status, "available");
      assert.equal(result.returns["12h"].status, "unavailable");
      assert.equal(result.returns["24h"].status, "available");
      assert.deepEqual(
        chart.points.map((p) => p.block.number),
        ["2", "4", "7", "8", "9", "11", "12"],
      );
      // An equal timestamp cannot substitute for the price at the new hash.
      await advance(await populate(ponder, 13, end, []));
      const unsampled = requireOk(await indexedBasketHistory(store, collection(parent, sample(13, end, 18).block)));
      assert.equal(unsampled.rows[0].returns["24h"].status, "unavailable");
    },
  );

  await t.test("a larger historical ledger keeps the same bounded volume index scan", async (t) => {
    // Inflate an expired interval only after all semantic comparisons finish.
    // The scoped Ponder tables carry the actual indexes from ponder.schema.ts.
    let prior = 0;
    for (const count of [2000, 20000]) {
      await ponder.query(
        `INSERT INTO ponder_g4.event_log
         SELECT $1,$2,'local','0x'||lpad(to_hex(i),64,'0'),$3,1,$4,$5,$4,i,i,$6,'Deposited',ARRAY[$4],'0x'
         FROM generate_series($7::int,$8::int) AS n(i)`,
        [...key, active, digest(1), start, child, prior + 100, count + 99],
      );
      await ponder.query(
        `INSERT INTO ponder_g4.settlement
         SELECT $1,$2,'local','0x'||lpad(to_hex(i),64,'0'),$3,'Deposited',$4,1,1,ARRAY[1]
         FROM generate_series($5::int,$6::int) AS n(i)`,
        [...key, child, buyer, prior + 100, count + 99],
      );
      await pool.query(
        `INSERT INTO fusion_app.trade_contribution
         SELECT $1,$2,'local',1,'0x'||lpad(to_hex(i),64,'0'),1,$3,$4,$5,$6,'direct',1
         FROM generate_series($7::int,$8::int) AS n(i)`,
        [...key, digest(1), start, active, child, prior + 100, count + 99],
      );
      await ponder.query("ANALYZE ponder_g4.event_log,ponder_g4.settlement");
      await migrator.query("ANALYZE fusion_app.trade_contribution");
      const explained = await pool.query(`EXPLAIN (ANALYZE,BUFFERS) ${volumeQuery}`, [
        ...key,
        1,
        5,
        start + 2,
        start + day + 2,
      ]);
      const plan = explained.rows.map((row) => row["QUERY PLAN"]).join("\n");
      t.diagnostic(
        `${count} expired trades: ${plan
          .split("\n")
          .filter((v) => v.includes("Execution Time") || v.includes("trade_window"))
          .join(" ")}`,
      );
      assert.match(plan, /Index .*Scan using trade_window /);
      assert.doesNotMatch(plan, /Seq Scan on (trade_contribution|event_log|settlement) /);
      for (const query of [depositQuery, nativeQuery]) {
        const proof = await pool.query(`EXPLAIN (ANALYZE,BUFFERS) ${query}`, [...key, 5]);
        const details = proof.rows.map((row) => row["QUERY PLAN"]).join("\n");
        assert.doesNotMatch(details, /Seq Scan on (event_log|settlement) /);
      }
      const started = performance.now();
      const history = requireOk(await readHistory(store, anchor(5, 100)));
      t.diagnostic(`History including the registry and marks took ${(performance.now() - started).toFixed(2)} ms`);
      assert.equal(history.ledger.platform, 21n);
      prior = count;
    }
    await pool.query("DELETE FROM fusion_app.trade_contribution WHERE block_number=5");
    assert.deepEqual(await readHistory(store, anchor(5, 100)), err({ code: "COVERAGE_GAP" }));
  });
});

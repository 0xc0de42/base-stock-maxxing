import assert from "node:assert/strict";
import { test } from "node:test";
import { err, none, ok, some, type Option } from "@fusion/catalog-contracts";
import { toSnakeCase } from "drizzle-orm/casing";
import { getTableConfig } from "drizzle-orm/pg-core";
import {
  checkpoint,
  eventLog,
  parseHead,
  type Checkpoint,
  type Cursor,
  type EventLog,
  type Head,
  type Position,
} from "../../../backend/src/indexing/model.js";
import { readPage } from "../../../backend/src/indexing/page.js";
import * as readSchema from "../../../backend/src/indexing/schema.js";
import * as onchain from "../../../packages/indexer/ponder.schema.js";
import { eventId } from "../../../packages/indexer/src/creation.js";

const hex = (byte: string, length = 32): `0x${string}` => `0x${byte.repeat(length)}`;
const scope = { scopeId: "fixture", generationId: "g1", streamId: "local" } as const;
const factory = hex("ab", 20);
const head: Head = { ...scope, fromBlock: 0n, throughBlock: 0n, throughHash: hex("aa"), revision: 1n };
const initial: Cursor = { through: none(), partial: none(), version: 0n, epoch: 0n };

function group(tx: number): EventLog[] {
  const transactionHash = hex(`1${tx}`);
  const kinds = ["Deposited", "PortfolioCreated"] as const;
  return kinds.map((kind, i) => {
    const emitter = kind === "PortfolioCreated" ? factory : hex(`2${tx}`, 20);
    const logIndex = tx * 10 + i;
    const topics = [hex("ff")];
    return {
      ...scope,
      kind,
      emitter,
      logIndex,
      topics,
      sourceId: factory,
      blockNumber: 0n,
      blockHash: head.throughHash,
      blockTimestamp: 100n,
      transactionHash,
      transactionIndex: tx,
      data: "0x",
      eventId: eventId(scope.scopeId, head.throughHash, transactionHash, {
        address: emitter,
        logIndex,
        topics,
        data: "0x",
        removed: false,
      }),
    };
  });
}

function history(logs: EventLog[], claimedCount = logs.length) {
  const checkpoint = {
    ...head,
    logCount: claimedCount,
    previousHash: null,
    sourceCounts: { [factory]: claimedCount },
    throughTimestamp: 100n,
  };
  return {
    checkpoint: async () => ok(checkpoint),
    logs: async (target: Checkpoint, after: Option<Position>, limit: number) => {
      assert.equal(target.throughBlock, checkpoint.throughBlock);
      assert.equal(target.throughHash, checkpoint.throughHash);
      return ok(logs.filter((log) => after.kind === "none" || log.logIndex > after.value.logIndex).slice(0, limit));
    },
  };
}

test("Fusion columns match Ponder names, PostgreSQL numeric types, nullability and arrays", () => {
  function definition(table: Parameters<typeof getTableConfig>[0]) {
    const { columns, name } = getTableConfig(table);
    return { name, columns: columns.map((column) => [toSnakeCase(column.name), column.getSQLType(), column.notNull]) };
  }
  for (const name of ["streamHead", "checkpoint", "eventLog"] as const) {
    assert.deepEqual(definition(readSchema[name]), definition(onchain[name]));
  }
});

test("scope, unsigned bounds and required checkpoint source counts fail closed on bad transport rows", () => {
  const row = { ...scope, throughHash: head.throughHash, fromBlock: "0", throughBlock: "0", revision: "1" };
  assert.deepEqual(parseHead([row], scope), ok(head));
  assert.deepEqual(parseHead([], scope), err({ code: "HEAD_UNAVAILABLE" }));
  for (const invalid of [
    [row, row],
    [{ ...row, streamId: "base" }],
    [{ ...row, generationId: "g2" }],
    [{ ...row, throughBlock: String(2n ** 256n) }],
    [{ ...row, revision: -1 }],
  ]) {
    assert.deepEqual(parseHead(invalid, scope), err({ code: "INVALID_HEAD" }));
  }
  const evidence = { ...row, throughTimestamp: "100", previousHash: null, logCount: 0, sourceCounts: { [factory]: 0 } };
  assert.ok(checkpoint.safeParse(evidence).success);
  for (const sourceCounts of [null, {}, { [factory]: 2 }, { other: 0 }])
    assert.ok(!checkpoint.safeParse({ ...evidence, sourceCounts }).success);
  const log = { ...group(0)[0], blockNumber: "0", blockTimestamp: "100" };
  assert.ok(eventLog.safeParse(log).success);
  for (const topics of [null, [], ["0x"], [...log.topics, null]])
    assert.ok(!eventLog.safeParse({ ...log, topics }).success);
});

test("one-row HTTP pages finish a transaction, retain partial progress and resume after the exact group", async () => {
  const logs = [...group(1), ...group(2)];
  const reader = history(logs);
  const result = await readPage(reader, head, initial, 1, 2);
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.value.logs, logs.slice(0, 2));
  assert.deepEqual(
    result.value.partial,
    some({ block: 0n, hash: head.throughHash, transactionIndex: 1, logIndex: 11, consumed: 2 }),
  );
  const rest = await readPage(reader, head, { ...initial, partial: result.value.partial }, 1, 2);
  assert.equal(rest.kind, "ok");
  assert.deepEqual(rest.value.logs, logs.slice(2));
  assert.deepEqual(rest.value.partial, none());
  assert.deepEqual(await readPage(reader, head, initial, 1, 1), err({ code: "GROUP_TOO_LARGE" }));
  const empty = await readPage(
    { ...history([]), logs: async () => assert.fail("empty range must not require an HTTP log read") },
    head,
    initial,
    1,
    1,
  );
  assert.equal(empty.kind, "ok");
  assert.deepEqual(empty.value.logs, []);
});

test("incomplete groups, altered identities and target changes cannot produce a committable page", async () => {
  const [seed, creation] = group(1);
  for (const rows of [
    [creation],
    [creation, seed],
    [seed, { ...creation, transactionIndex: 2 }],
    [seed, { ...creation, eventId: seed.eventId }],
    [{ ...seed, generationId: "other" }, creation],
    [seed, { ...creation, blockHash: hex("bc") }],
  ]) {
    assert.deepEqual(await readPage(history(rows), head, initial, 10, 10), err({ code: "INVALID_PAGE" }));
  }
  assert.deepEqual(await readPage(history([seed, creation], 4), head, initial, 10, 10), err({ code: "COVERAGE_GAP" }));
  const reader = history([seed, creation]);
  const target = await reader.checkpoint();
  assert.equal(target.kind, "ok");
  let count = 0;
  const changing = {
    ...reader,
    checkpoint: async () => (++count === 1 ? target : ok({ ...target.value, throughHash: hex("ff") })),
  };
  assert.deepEqual(await readPage(changing, head, initial, 1, 2), err({ code: "STALE_BATCH" }));
});

test("a standalone settlement and multiple active source counts share one checkpoint", async () => {
  const first = group(1)[0];
  const other = { ...group(2)[0], sourceId: hex("bc", 20), kind: "Redeemed" } as const;
  const reader = history([first, other]);
  const target = await reader.checkpoint();
  assert.equal(target.kind, "ok");
  const sourceCounts = { [factory]: 1, [other.sourceId]: 1, [hex("ef", 20)]: 0 };
  const checkpoint = async () => ok({ ...target.value, sourceCounts });
  const page = await readPage({ ...reader, checkpoint }, head, initial, 10, 10);
  assert.equal(page.kind, "ok");
  assert.deepEqual(page.value.logs, [first, other]);
  let attempts = 0;
  const changed = async () =>
    ++attempts === 1
      ? checkpoint()
      : ok({ ...target.value, sourceCounts: { ...sourceCounts, [other.sourceId]: 0, [hex("ef", 20)]: 1 } });
  assert.deepEqual(
    await readPage({ ...reader, checkpoint: changed }, head, initial, 10, 10),
    err({ code: "STALE_BATCH" }),
  );
});

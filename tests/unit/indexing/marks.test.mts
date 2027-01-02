import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { err, none, some, type BasketSnapshot } from "@fusion/catalog-contracts";
import { Client } from "pg";
import { readMarks, readSamples } from "../../../backend/src/indexing/marks.js";
import { requireOk } from "../../../scripts/indexer/local.mjs";

const hex = (n: number, bytes = 32) => "0x" + n.toString(16).padStart(bytes * 2, "0");
const scope = { scopeId: "dev:marks", generationId: "g1" };
const factory = hex(1, 20);
const vault = hex(2, 20);

function basket(block: number, supply: BasketSnapshot["supply"]): BasketSnapshot {
  const value = { valueUsdc: some("1.5"), currentPercent: some("100.0") };
  return {
    block: { number: String(block), hash: hex(block) },
    supply,
    composition: "standard",
    executionLegs: 1,
    holdings: [{ address: hex(3, 20), kind: "token", quantity: some("7"), targetBps: none(), ...value }],
    exposure: [
      {
        chainId: 8453,
        address: hex(3, 20),
        kind: "token",
        ...value,
        sources: [{ via: none(), valueUsdc: some("1.5"), percentagePoints: some("100.0") }],
      },
    ],
    parents: [],
  };
}

/** A row as PostgreSQL returns it. `supply` is the column that only `readSamples` selects. */
function stored(block: number, numerator: string | null, supply: BasketSnapshot["supply"] = some("100")) {
  return {
    vault,
    factory,
    block_number: String(block),
    block_hash: hex(block),
    block_timestamp: String(1000 + block),
    method: "stored-route-spot-backing",
    basket: basket(block, supply),
    supply,
    complete: numerator !== null,
    numerator,
    denominator: numerator === null ? null : "3",
  };
}

function database(t: TestContext, rows: unknown[]) {
  const db = Object.assign(new Client(), { release() {} });
  const query = t.mock.method(db, "query", async () => ({ rows }));
  return { db, query };
}

test("samples keep every mark, including partial ones, with the fields that history uses", async (t) => {
  const rows = [stored(1, "10"), stored(2, null), stored(3, "0", some("0")), stored(4, "9", none())];
  const { db } = database(t, rows);
  const marks = requireOk(await readMarks(db, scope, 4n, [vault]));
  const samples = requireOk(await readSamples(db, scope, 4n, [vault]));
  assert.equal(samples.length, rows.length);
  assert.deepEqual(
    samples,
    marks.map(({ mark: { address, factory, backing, basket }, atMs }) => ({
      mark: { address, factory, backing, basket: { block: basket.block, supply: basket.supply } },
      atMs,
    })),
  );
});

test("an invalid sample rejects the whole read", async (t) => {
  for (const patch of [
    { supply: null },
    { supply: some("-1") },
    { numerator: null },
    { denominator: "0" },
    { complete: false },
    { block_hash: "0x12" },
    { block_timestamp: "-1" },
    { method: "other" },
    { vault: "0x12" },
  ]) {
    const { db } = database(t, [stored(1, "10"), { ...stored(2, "10"), ...patch }]);
    assert.deepEqual(await readSamples(db, scope, 2n, [vault]), err({ code: "INVALID_MARK" }), JSON.stringify(patch));
  }
});

test("a long history lets other work run before it finishes", async (t) => {
  const { db } = database(
    t,
    Array.from({ length: 2_000 }, (_, index) => stored(index + 1, "10")),
  );
  let finished = false;
  const read = readSamples(db, scope, 2_000n, [vault]).finally(() => {
    finished = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  assert.equal(requireOk(await read).length, 2_000);
});

test("no vaults means no query", async (t) => {
  const { db, query } = database(t, []);
  assert.deepEqual(requireOk(await readSamples(db, scope, 1n, [])), []);
  assert.equal(query.mock.callCount(), 0);
});

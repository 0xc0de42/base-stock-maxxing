import assert from "node:assert/strict";
import { test } from "node:test";
import { trendingFeed } from "../../../backend/src/catalog/clankerTrending.js";

const a = "0x" + "a".repeat(40);
const b = "0x" + "b".repeat(40);
const pool = "0x" + "c".repeat(64);
const entry = (address: string, token: string) => ({
  attributes: { address },
  relationships: { base_token: { data: { id: "base_" + token } } },
});
const token = (address: string) => ({
  contract_address: address,
  chain_id: 8453,
  name: "Example",
  symbol: "EX",
});

await test("trending joins pool IDs to Base contracts in provider order and keeps only the first pool per token", () => {
  const result = trendingFeed.parse({
    trending: [entry(pool, b), entry(a, a), entry(b, b)],
    tokens: {
      [a]: token(a),
      [b]: token(b),
      [pool]: token(b.replace(/b/g, "B")),
    },
  });
  assert.deepEqual(
    result.map((row) => row.address),
    [b, a],
  );
});

await test("foreign, mismatched and malformed observations cannot replace good tokens", () => {
  for (const bad of [token(b), { ...token(a), chain_id: 1 }, { ...token(a), name: " " }, null]) {
    const tokens = { [a]: bad, [b]: token(b) };
    assert.equal(trendingFeed.safeParse({ trending: [entry(a, a)], tokens }).success, false);
    assert.deepEqual(
      trendingFeed.parse({ trending: [entry(a, a), entry(b, b)], tokens }).map((row) => row.address),
      [b],
    );
  }
  assert.equal(trendingFeed.safeParse({ trending: [], tokens: {} }).success, false);
});

await test("a missing or malformed discovery transaction cannot prevent independent ranking", () => {
  for (const tx_hash of [undefined, "invalid", "0x" + "0".repeat(64), pool]) {
    const [record] = trendingFeed.parse({
      trending: [entry(a, a)],
      tokens: { [a]: { ...token(a), tx_hash } },
    });
    assert.deepEqual(record.transaction, tx_hash === pool ? { kind: "some", value: pool } : { kind: "none" });
  }
});

await test("deployment dates are optional diagnostics and malformed dates cannot drop a ranked address", () => {
  for (const deployed_at of ["2026-12-30T14:01:54Z", "invalid", undefined]) {
    const [record] = trendingFeed.parse({
      trending: [entry(a, a)],
      tokens: { [a]: { ...token(a), deployed_at } },
    });
    assert.deepEqual(
      record.deployedAt,
      deployed_at?.endsWith("Z") ? { kind: "some", value: Date.parse(deployed_at) / 1000 } : { kind: "none" },
    );
  }
});

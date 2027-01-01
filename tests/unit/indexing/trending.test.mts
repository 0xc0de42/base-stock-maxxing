import assert from "node:assert/strict";
import { test } from "node:test";
import { rankListed } from "../../../backend/src/indexing/trending.js";

const a = "0x" + "a".repeat(40);
const b = "0x" + "b".repeat(40);
const c = "0x" + "c".repeat(40);
const token = (address: string) => ({ address, symbol: "EX", name: "Example" });

test("observed tokens lead in feed order and the rest keep their listed order", () => {
  assert.deepEqual(rankListed([a, b, c], [token(c), token(b)]), [c, b, a]);
  assert.deepEqual(rankListed([a, b, a], [token(b)]), [b, a]);
  assert.deepEqual(rankListed([a, b], []), [a, b]);
});

test("ranking matches addresses without case and never adds a token that is not listed", () => {
  const checksummed = "0x" + "B".repeat(40);
  assert.deepEqual(rankListed([a, checksummed], [token(c), token(b)]), [checksummed, a]);
  assert.deepEqual(rankListed([], [token(c)]), []);
});

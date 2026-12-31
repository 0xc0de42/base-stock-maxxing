import assert from "node:assert/strict";
import { test } from "node:test";
import { rankEligible } from "../../../backend/src/indexing/trending.js";

const a = "0x" + "a".repeat(40);
const b = "0x" + "b".repeat(40);
const c = "0x" + "c".repeat(40);
const token = (address: string) => ({ address, symbol: "EX", name: "Example" });

test("ranking excludes missing evidence and keeps the newest remaining eligible launches", () => {
  const feed = [token(c), token(b.replaceAll("b", "B"))];
  assert.deepEqual(rankEligible([a, b, a], feed), [b, a]);
  assert.deepEqual(rankEligible([], feed), []);
});

test("a missing or invalid provider sample preserves eligible order", () => {
  for (const feed of [undefined, [], { tokens: [] }, [token("bad")]])
    assert.deepEqual(rankEligible([a, b], feed), [a, b]);
});

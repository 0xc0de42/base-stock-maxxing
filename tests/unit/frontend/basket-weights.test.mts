import assert from "node:assert/strict";
import test from "node:test";
import { evenBps, setRowBps } from "../../../frontend/src/fusion/create/bps.ts";

const FULL = 10_000, open = new Set<number>();
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

test("an even split always adds up to the whole and leaves locked rows alone", () => {
  assert.deepEqual(evenBps([0], FULL), [10_000]);
  assert.deepEqual(evenBps([0, 0, 0], FULL), [3334, 3333, 3333]);
  assert.deepEqual(evenBps([5000, 1, 2], FULL, new Set([0])), [5000, 2500, 2500]);
  assert.deepEqual(evenBps([6000, 4000], FULL, new Set([0, 1])), [6000, 4000]);
  for (let n = 1; n <= 10; n++) assert.equal(sum(evenBps(Array(n).fill(0), FULL)), FULL);
});

test("raising a weight takes the unassigned part first, then from the other rows in proportion", () => {
  assert.deepEqual(setRowBps([2000, 3000], 0, 6000, FULL, open), [6000, 3000]);
  assert.deepEqual(setRowBps([5000, 3000, 2000], 0, 7500, FULL, open), [7500, 1500, 1000]);
  assert.deepEqual(setRowBps([5000, 5000], 0, 10_000, FULL, open), [10_000, 0]);
});

test("lowering a weight changes no other row, and locked rows are never taken from", () => {
  assert.deepEqual(setRowBps([5000, 5000], 0, 2000, FULL, open), [2000, 5000]);
  assert.deepEqual(setRowBps([5000, 3000, 2000], 0, 9999, FULL, new Set([1])), [7000, 3000, 0]);
});

test("no change makes a basket exceed the whole or a weight go below zero", () => {
  for (let step = 0; step <= FULL; step += 37) {
    const next = setRowBps([3334, 3333, 1], 1, step, FULL, open);
    assert.ok(sum(next) <= FULL && next.every((value) => value >= 0), JSON.stringify(next));
  }
});

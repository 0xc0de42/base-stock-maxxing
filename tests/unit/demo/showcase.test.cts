import test from "node:test";
import assert from "node:assert/strict";
import { AbiCoder, keccak256 } from "ethers";
import { ax1, indexedSlot } from "../../../scripts/demo/showcase";
import { verifyWeights } from "../../../scripts/demo/launch-evidence";
import { ROUTE_TUPLE } from "../../../packages/fusion-read/src/indexAbi";
import stocks from "../../../backend/src/catalog/cstockPools.json";
import type { Address } from "../../../frontend/src/fusion/live/types";

const first = "0x0000000000000000000000000000000000000011";
const second = "0x0000000000000000000000000000000000000022";
const children = new Map<string, Address>([["D0001", first], ["D0002", second]]);

test("showcase keeps 96 distinct symbols and reserves only three stock slots", () => {
  const slots = Array.from({ length: 96 }, (_, i) => indexedSlot(i, 96, children));
  assert.equal(new Set(slots.map(s => s.form.symbol)).size, 96);
  assert.deepEqual(slots.slice(0, 3).map(s => s.form.name),
    ["Chipmakers", "Base and Big Tech", "Tech Basket of Baskets"]);
  assert.deepEqual(slots[1].form.picks[1], { asset: ax1.token, weight: "30" });
  for (const [i, slot] of slots.entries()) {
    const previous = indexedSlot(i, 96);
    assert.equal(slot.form.symbol, previous.form.symbol);
    if (i >= 3) assert.deepEqual(slot, previous);
  }
});

test("parent requires both confirmed children even when resuming after a partial launch", () => {
  assert.throws(() => indexedSlot(2, 96, new Map([["D0001", first]])), /missing confirmed D0002/);
  assert.deepEqual(indexedSlot(2, 96, children).form.picks, [
    { asset: first, weight: "50" }, { asset: second, weight: "50" },
  ]);
});

test("receipt weights use value, reject swapped assets, changed amounts and drift", () => {
  const slot = indexedSlot(2, 96, children);
  const legs = [
    { asset: first, amount: "25", ratio: { numerator: "1", denominator: "2" } },
    { asset: second, amount: "50", ratio: { numerator: "1", denominator: "1" } },
  ];
  assert.deepEqual(verifyWeights(slot, legs, [25n, 50n]), [first, second]);
  assert.throws(() => verifyWeights(slot, [...legs].reverse(), [50n, 25n]));
  assert.throws(() => verifyWeights(slot, legs, [26n, 50n]), /changed quantity/);
  legs[0].ratio.denominator = "1";
  assert.throws(() => verifyWeights(slot, legs, [25n, 50n]), /initial weights/);
});

test("verified direct AX1 route matches the recorded executor digest", () => {
  const route = [0, [[ax1.token, stocks.usdc, 0, 200, ax1.hook]], [], []];
  assert.equal(keccak256(AbiCoder.defaultAbiCoder().encode([ROUTE_TUPLE], [route])), ax1.digest);
});

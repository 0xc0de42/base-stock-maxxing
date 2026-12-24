import test from "node:test";
import assert from "node:assert/strict";
import { launchHoldings } from "../../../scripts/demo/launch-evidence";
// Records of one real batch, each with the snapshot once read from Anvil at its launch block.
import saved from "./fixtures/launch-records.json";

const symbols: Record<string, string> = {
  "0xB2000000000000000000000d8Ce462E99ee7A47B": "AMDc", "0xb20000000000000000000078ee7ce2fE4908108C": "NVDAc",
};
const [chipmakers, bigTech, parent] = saved.map(({ launchExposure, ...record }) => ({ record, onChain: launchExposure }));

test("launch holdings come from the launch record and match what the launch block held", () => {
  const legs = chipmakers.record.review.legs.map(leg => ({ ...leg, symbol: symbols[leg.asset] }));
  const { total, positions } = launchHoldings({ ...chipmakers.record, review: { ...chipmakers.record.review, legs } });
  assert.deepEqual(positions.map(p => p.symbol), chipmakers.onChain.positions.map(p => p.symbol));
  assert.equal(total, positions.reduce((sum, p) => sum + p.value, 0n));
  for (const [i, position] of positions.entries()) {
    const read = BigInt(chipmakers.onChain.positions[i].value);
    const drift = position.value > read ? position.value - read : read - position.value;
    assert(drift * 1_000n <= read, `${position.symbol} differs by ${drift} raw USDC`);
  }
});

test("a portfolio of portfolios is split into its children's tokens within one percentage point", () => {
  const { positions } = launchHoldings(parent.record, [chipmakers.record, bigTech.record]);
  const assets = [...chipmakers.record.review.legs, ...bigTech.record.review.legs].map(leg => leg.asset);
  assert.deepEqual(positions.map(p => p.symbol), ["USDC", ...assets]);
  for (const [i, position] of positions.entries()) {
    const drift = Number(position.ppm) - Number(parent.onChain.positions[i].ppm);
    assert(Math.abs(drift) <= 10_000, `${position.symbol} differs by ${drift} ppm`);
  }
});

test("an incomplete record is refused", () => {
  assert.throws(() => launchHoldings({ review: { legs: [], fees: {} } }));
  assert.throws(() => launchHoldings({ ...chipmakers.record, review: { ...chipmakers.record.review, legs: undefined } }));
});

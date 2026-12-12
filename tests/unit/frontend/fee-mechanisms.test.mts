import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";

const compiled = buildSync({
  stdin: {
    contents: 'export * from "./src/fusion/index/feeMechanisms";',
    resolveDir: new URL("../../../frontend/", import.meta.url).pathname,
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
});
const mod = { exports: {} as typeof import("../../../frontend/src/fusion/index/feeMechanisms.ts") };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
const { DEFAULT_FEE_MIX, feeMixAmounts, feeMixSplit, parseFeeMix, toggleFeeMechanism } = mod.exports;

test("a mix maps to the accumulation weight and a creator claim that includes every preview weight", () => {
  assert.deepEqual(feeMixSplit(DEFAULT_FEE_MIX), { kind: "ok", value: { accumulationBps: 7_000, creatorClaimBps: 3_000, previewBps: 0 } });
  assert.deepEqual(feeMixSplit([{ id: "lighter", bps: 2_500 }, { id: "acc", bps: 6_000 }, { id: "revvy", bps: 1_500 }]),
    { kind: "ok", value: { accumulationBps: 6_000, creatorClaimBps: 4_000, previewBps: 4_000 } });
  // A selected mechanism at zero is a valid choice, not a missing one.
  assert.deepEqual(feeMixSplit([{ id: "acc", bps: 0 }, { id: "creator", bps: 10_000 }]),
    { kind: "ok", value: { accumulationBps: 0, creatorClaimBps: 10_000, previewBps: 0 } });
});

test("an unfilled mix is incomplete while a contradictory one is invalid", () => {
  assert.deepEqual(feeMixSplit([]), { kind: "error", error: "FEE_MIX_INCOMPLETE" });
  assert.deepEqual(feeMixSplit([{ id: "acc", bps: 9_950 }]), { kind: "error", error: "FEE_MIX_INCOMPLETE" });
  assert.deepEqual(feeMixSplit([{ id: "acc", bps: 6_000 }, { id: "creator", bps: 4_050 }]), { kind: "error", error: "FEE_MIX_INVALID" });
  assert.deepEqual(feeMixSplit([{ id: "creator", bps: 5_000 }, { id: "creator", bps: 5_000 }]), { kind: "error", error: "FEE_MIX_INVALID" });
});

test("toggling adds a mechanism with the unassigned share and removing one leaves its share unassigned", () => {
  const removed = toggleFeeMechanism(DEFAULT_FEE_MIX, "creator");
  assert.deepEqual(removed, [{ id: "acc", bps: 7_000 }]);
  assert.deepEqual(feeMixSplit(removed).kind, "error");
  assert.deepEqual(toggleFeeMechanism(removed, "hyperliquid"), [{ id: "acc", bps: 7_000 }, { id: "hyperliquid", bps: 3_000 }]);
  assert.deepEqual(toggleFeeMechanism(DEFAULT_FEE_MIX, "buyback"), [...DEFAULT_FEE_MIX, { id: "buyback", bps: 0 }]);
});

test("example amounts keep the contract's accumulation and divide the creator claim exactly by weight", () => {
  const mix = [{ id: "acc", bps: 4_000 }, { id: "creator", bps: 3_000 }, { id: "avantis", bps: 2_000 }, { id: "lighter", bps: 1_000 }] as const;
  const amounts = feeMixAmounts(mix, { accumulation: 720_000n, creator: 1_080_001n });
  assert.equal(amounts.get("acc"), 720_000n);
  assert.equal(amounts.get("creator"), 540_000n);
  assert.equal(amounts.get("avantis"), 360_000n);
  assert.equal(amounts.get("lighter"), 180_001n);
  assert.equal([...amounts.values()].reduce((sum, value) => sum + value, 0n), 1_800_001n);
  assert.equal(feeMixAmounts([{ id: "acc", bps: 10_000 }, { id: "creator", bps: 0 }], { accumulation: 5n, creator: 0n }).has("creator"), false);
});

test("stored drafts restore a mix still being filled but drop malformed or contradictory ones", () => {
  assert.deepEqual(parseFeeMix([{ id: "acc", bps: 5_000 }]), [{ id: "acc", bps: 5_000 }]);
  for (const value of [undefined, "acc", [null], [{ id: "acc" }], [{ id: "hlp", bps: 100 }], [{ id: "acc", bps: "7000" }],
    [{ id: "acc", bps: 9_000 }, { id: "creator", bps: 2_000 }]])
    assert.equal(parseFeeMix(value), undefined, JSON.stringify(value));
});

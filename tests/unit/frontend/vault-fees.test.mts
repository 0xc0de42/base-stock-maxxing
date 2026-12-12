import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";

const compiled = buildSync({
  stdin: {
    contents: 'export * from "./src/fusion/index/vaultFees"; export * from "./src/fusion/index/feePolicy";',
    resolveDir: new URL("../../../frontend/", import.meta.url).pathname,
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
});
const mod = { exports: {} as typeof import("../../../frontend/src/fusion/index/vaultFees.ts") &
  typeof import("../../../frontend/src/fusion/index/feePolicy.ts") };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
const { VAULT_FEE_DEFAULTS, vaultFeeExample, vaultFeeInput } = mod.exports;

test("vault fee defaults are 2% to buy, 2% to sell and a 70% accumulation, 30% creator mix", () => {
  assert.deepEqual(vaultFeeInput(VAULT_FEE_DEFAULTS), {
    kind: "ok", value: { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "70" },
  });
});

test("vault fee inputs accept each side's bounds independently and normalize the text", () => {
  assert.deepEqual(vaultFeeInput({ buyTax: " 1.00 ", sellTax: "10", feeMix: [{ id: "creator", bps: 10_000 }] }), {
    kind: "ok", value: { depositPercent: "1", withdrawalPercent: "10", accumulationPercent: "0" },
  });
  assert.deepEqual(vaultFeeInput({ buyTax: "2.05", sellTax: "2.5", feeMix: [{ id: "acc", bps: 10_000 }] }), {
    kind: "ok", value: { depositPercent: "2.05", withdrawalPercent: "2.5", accumulationPercent: "100" },
  });
});

test("vault fee inputs reject out-of-range, over-precise and malformed percentages", () => {
  for (const rate of ["", "0", "0.99", "10.01", "2.005", "-2", "2%", "1e1", "abc"]) {
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, buyTax: rate }).kind, "error", `buy ${rate}`);
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, sellTax: rate }).kind, "error", `sell ${rate}`);
  }
});

test("the contract receives only the accumulation weight; preview mechanisms fold into the creator claim", () => {
  assert.deepEqual(vaultFeeInput({ ...VAULT_FEE_DEFAULTS,
    feeMix: [{ id: "acc", bps: 5_000 }, { id: "hyperliquid", bps: 2_000 }, { id: "creator", bps: 1_000 }, { id: "buyback", bps: 2_000 }] }), {
    kind: "ok", value: { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "50" },
  });
  assert.deepEqual(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, feeMix: [{ id: "avantis", bps: 10_000 }] }), {
    kind: "ok", value: { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "0" },
  });
});

test("vault fee inputs reject a missing, empty, unfilled or malformed mix", () => {
  for (const feeMix of [undefined, [], [{ id: "acc", bps: 6_950 }], [{ id: "acc", bps: 7_000 }, { id: "creator", bps: 3_050 }],
    [{ id: "acc", bps: 5_000 }, { id: "acc", bps: 5_000 }], [{ id: "acc", bps: 7_000.5 }, { id: "creator", bps: 2_999.5 }],
    [{ id: "acc", bps: -100 }, { id: "creator", bps: 10_100 }]] as const)
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, feeMix }).kind, "error", JSON.stringify(feeMix));
});

test("the fee example follows the published protocol share and divides the rest exactly", () => {
  const gross = 100_000_000n;
  for (const [rateBps, total, protocol] of [
    [100, 1_000_000n, 500_000n], [200, 2_000_000n, 500_000n], [500, 5_000_000n, 500_000n],
    [750, 7_500_000n, 750_000n], [1_000, 10_000_000n, 1_000_000n],
  ] as const) {
    const fee = vaultFeeExample(rateBps, 7_000, gross);
    assert.deepEqual([fee.gross, fee.total, fee.protocol], [gross, total, protocol]);
    assert.equal(fee.protocol + fee.creator + fee.accumulation, fee.total);
    assert.equal(fee.accumulation, (total - protocol) * 7n / 10n);
  }
  assert.equal(vaultFeeExample(200, 10_000, gross).creator, 0n);
  assert.equal(vaultFeeExample(200, 0, gross).accumulation, 0n);
  assert.deepEqual(vaultFeeExample(200, 7_000, 101n), {
    gross: 101n, total: 3n, protocol: 0n, creator: 0n, accumulation: 3n,
  });
});

test("nested vault fees use the full pre-fee USDC amount in either direction", () => {
  const { nestedVaultFees } = mod.exports;
  const buy = vaultFeeExample(200, 7_000, 100_000_000n);
  const sale = vaultFeeExample(200, 7_000, 98_000_000n);
  assert.equal(nestedVaultFees(buy, 0n, true), undefined);
  assert.deepEqual(nestedVaultFees(buy, 1_960_000n, true),
    { childTotal: 1_960_000n, combinedTotal: 3_960_000n, effectiveBps: 396n });
  assert.deepEqual(nestedVaultFees(sale, 2_000_000n, false),
    { childTotal: 2_000_000n, combinedTotal: 3_960_000n, effectiveBps: 396n });
});

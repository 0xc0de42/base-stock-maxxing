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

test("vault fee defaults are 2% to buy, 2% to sell and 70% accumulation", () => {
  assert.deepEqual(vaultFeeInput(VAULT_FEE_DEFAULTS), {
    kind: "ok", value: { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "70" },
  });
});

test("vault fee inputs accept each side's bounds independently and normalize the text", () => {
  assert.deepEqual(vaultFeeInput({ buyTax: " 1.00 ", sellTax: "10", acc: "0" }), {
    kind: "ok", value: { depositPercent: "1", withdrawalPercent: "10", accumulationPercent: "0" },
  });
  assert.deepEqual(vaultFeeInput({ buyTax: "2.05", sellTax: "2.5", acc: "100" }), {
    kind: "ok", value: { depositPercent: "2.05", withdrawalPercent: "2.5", accumulationPercent: "100" },
  });
});

test("vault fee inputs reject out-of-range, over-precise and malformed percentages", () => {
  for (const rate of ["", "0", "0.99", "10.01", "2.005", "-2", "2%", "1e1", "abc"]) {
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, buyTax: rate }).kind, "error", `buy ${rate}`);
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, sellTax: rate }).kind, "error", `sell ${rate}`);
  }
  for (const share of ["", "100.01", "101", "-1", "70.555"])
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, acc: share }).kind, "error", `accumulation ${share}`);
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

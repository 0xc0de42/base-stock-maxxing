import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { AbiCoder, type JsonRpcProvider } from "ethers";
import { defaultForm } from "../../../frontend/src/fusion/core.ts";
import { IndexClient } from "../../../frontend/src/fusion/index/client.ts";
import { indexInputFromOriginalForm } from "../../../frontend/src/fusion/index/originalIndexLaunch.ts";
import type { IndexCreateInput, IndexDeployment, StrategyWeights } from "../../../frontend/src/fusion/index/types.ts";
import { feeOracle } from "../../../scripts/contracts/strategy-fork-oracle.cts";
import { testDouble } from "../../helpers/test-double.cts";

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
const { VAULT_FEE_DEFAULTS, isFeeVault, needsFeeReview, strategyFeeQuote, vaultFeeExample, vaultFeeInput } = mod.exports;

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

const sample = [4_000, 1_000, 2_000, 1_500, 1_500] as const;
const mix = [{ id: "lighter", bps: 1_500 }, { id: "creator", bps: 1_000 }, { id: "acc", bps: 4_000 },
  { id: "hyperliquid", bps: 1_500 }, { id: "avantis", bps: 2_000 }] as const;

test("V6 uses canonical tuple bytes and launch identity across click orders and binds every non-basket change", () => {
  const form = { ...defaultForm(null), ...VAULT_FEE_DEFAULTS, draftId: "8ed18c76-b522-4c48-af56-5b3dadcc7910", feeMix: mix };
  const reversed = { ...form, feeMix: [...mix].reverse() };
  const first = indexInputFromOriginalForm(form, "5", 6);
  const second = indexInputFromOriginalForm(reversed, "5", 6);
  assert.ok(first.draftId);
  assert.deepEqual(first, second);
  const coder = AbiCoder.defaultAbiCoder();
  for (const selection of [form, reversed]) {
    const fees = vaultFeeInput(selection, 6);
    assert.equal(fees.kind, "ok");
    assert.deepEqual(fees.value, { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "40", weights: sample });
    assert.deepEqual(first.fees, fees.value);
    assert.equal(coder.encode(["uint16[5]"], [fees.value.weights]), coder.encode(["uint16[5]"], [sample]));
  }
  const changed = indexInputFromOriginalForm({ ...form, feeMix: mix.map(entry => ({
    ...entry, bps: entry.id === "lighter" ? 1_499 : entry.id === "hyperliquid" ? 1_501 : entry.bps,
  })) }, "5", 6);
  assert.equal(changed.fees?.accumulationPercent, first.fees?.accumulationPercent);
  assert.notEqual(changed.draftId, first.draftId);
  assert.deepEqual(indexInputFromOriginalForm(form, "5", 5), indexInputFromOriginalForm(form, "5"));
  assert.notEqual(indexInputFromOriginalForm(form, "5", 5).draftId, first.draftId);
});

test("V6 fills omitted legs with zero and derives the exact accumulation percentage from the basket leg", () => {
  for (const [feeMix, weights, accumulationPercent] of [
    [VAULT_FEE_DEFAULTS.feeMix, [7_000, 3_000, 0, 0, 0], "70"],
    [[{ id: "acc", bps: 10_000 }], [10_000, 0, 0, 0, 0], "100"],
    [[{ id: "avantis", bps: 10_000 }, { id: "buyback", bps: 0 }], [0, 0, 10_000, 0, 0], "0"],
    [[{ id: "lighter", bps: 9_999 }, { id: "acc", bps: 1 }, { id: "revvy", bps: 0 }], [1, 0, 0, 9_999, 0], "0.01"],
    [[{ id: "hyperliquid", bps: 77 }, { id: "acc", bps: 9_923 }], [9_923, 0, 0, 0, 77], "99.23"],
  ] as const) {
    assert.deepEqual(vaultFeeInput({ buyTax: "1.01", sellTax: "10", feeMix }, 6),
      { kind: "ok", value: { depositPercent: "1.01", withdrawalPercent: "10", accumulationPercent, weights } });
  }
});

test("V6 refuses unsupported allocations, duplicate legs, incomplete totals and non-integral or invalid weights", () => {
  const invalid = { kind: "error", error: "INVALID_VAULT_FEES" };
  for (const version of [2, 4, 7]) assert.deepEqual(vaultFeeInput(VAULT_FEE_DEFAULTS, version), invalid);
  for (const feeMix of [undefined, [], [{ id: "revvy", bps: 10_000 }], [{ id: "buyback", bps: 1 }, { id: "creator", bps: 9_999 }],
    [{ id: "avantis", bps: 10_000 }, { id: "avantis", bps: 0 }], [{ id: "acc", bps: 9_999 }],
    [{ id: "acc", bps: 5_000 }, { id: "lighter", bps: 5_001 }], [{ id: "lighter", bps: -1 }, { id: "acc", bps: 10_001 }],
    [{ id: "acc", bps: 9_999.5 }, { id: "creator", bps: 0.5 }], [{ id: "avantis", bps: NaN }], [{ id: "acc", bps: Infinity }]] as const)
    assert.deepEqual(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, feeMix }, 6), invalid);
  for (const rate of ["0.99", "10.01", "4.555", "1e1", ""]) {
    assert.deepEqual(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, buyTax: rate }, 6), invalid);
    assert.deepEqual(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, sellTax: rate }, 6), invalid);
  }
});

test("the same selection credits V5 previews to the creator and matches the V6 FeeAllocated seed event", () => {
  const gross = 5_000_000n;
  const legacy = vaultFeeInput({ ...VAULT_FEE_DEFAULTS, feeMix: mix }, 5);
  assert.equal(legacy.kind, "ok");
  assert.equal("weights" in legacy.value, false);
  const policy = mod.exports.vaultFeeConfig(legacy.value);
  const v5 = mod.exports.vaultFeeQuote(gross, policy.depositRate, policy.accumulationBps);
  assert.deepEqual(v5, { gross, total: 100_000n, protocol: 25_000n, accumulation: 30_000n, creator: 45_000n });
  const v6 = strategyFeeQuote(gross, policy.depositRate, sample);
  assert.deepEqual(v6, { ...v5, creator: 7_500n, strategy: { weights: sample, avantis: 15_000n, llp: 11_250n, hlp: 11_250n } });
  assert.deepEqual(vaultFeeExample(200, sample, gross), v6);
  assert.deepEqual(mod.exports.nestedVaultFees(v6, 98_000n, true),
    { childTotal: 98_000n, combinedTotal: 198_000n, effectiveBps: 396n });
});

test("strategy allocations agree with the independent oracle for rounding, sparse mixes, rate clamps and final exits", () => {
  const selections: readonly StrategyWeights[] = [
    sample, [4_000, 6_000, 0, 0, 0], [4_000, 1_000, 5_000, 0, 0], [0, 1, 0, 9_999, 0],
    [0, 0, 0, 0, 10_000], [10_000, 0, 0, 0, 0], [1, 0, 3_333, 3_333, 3_333], [3_781, 27, 0, 6_192, 0],
  ];
  for (const weights of selections) {
    for (const gross of [0n, 1n, 51n, 101n, 4_950_495n, 4_999_899n, 10n ** 24n + 1n]) {
      for (const rate of [1_000_000n, 2_000_000n, 4_999_999n, 5_000_000n, 5_000_001n, 10_000_000n]) {
        for (const finalExit of [false, true]) {
          const { totalFee, protocol, basket, creator, avantis, llp, hlp } = feeOracle(gross, rate, weights.map(BigInt), finalExit);
          const quote = strategyFeeQuote(gross, rate, weights, finalExit);
          assert.deepEqual(quote, { gross, total: totalFee, protocol, accumulation: basket, creator,
            strategy: { weights, avantis, llp, hlp } });
        }
      }
    }
  }
});

test("a single non-basket unit goes to the last enabled leg and only basket cash moves on full exit", () => {
  const weights = [4_000, 1_000, 3_000, 2_000, 0] as const;
  const normal = strategyFeeQuote(51n, 2_000_000n, weights);
  assert.deepEqual(normal, { gross: 51n, total: 2n, protocol: 0n, accumulation: 1n, creator: 0n,
    strategy: { weights, avantis: 0n, llp: 1n, hlp: 0n } });
  assert.deepEqual(strategyFeeQuote(51n, 2_000_000n, weights, true), { ...normal, accumulation: 0n, creator: 1n });
});

test("fee review covers both vault factories and rejects incompatible creation weights before RPC", async () => {
  const account = "0x1111111111111111111111111111111111111111";
  const v5 = { schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5, deploymentBlock: 1,
    settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    contracts: { factory: "0x5555555555555555555555555555555555555555", implementation: account, executor: account } } as const;
  const v6: IndexDeployment = { ...v5, executionVersion: 6, routePolicyVersion: 1, preview: account,
    contracts: { ...v5.contracts, factory: "0x6666666666666666666666666666666666666666" },
    routeConfigHash: "0x" + "a".repeat(64), previousVaultDeployments: [v5] };
  const provider = testDouble<JsonRpcProvider>({ getBlock: () => assert.fail("invalid fees reached the provider") });
  const client = new IndexClient(v6, provider);
  assert.equal(isFeeVault(client), true);
  assert.equal(needsFeeReview(client, v6.contracts.factory), true);
  assert.equal(needsFeeReview(client, v5.contracts.factory), true);
  assert.equal(needsFeeReview(client, account), false);
  const input: IndexCreateInput = { name: "Test", symbol: "TST", description: "", budgetUsdc: "5", slippagePercent: "1",
    picks: [{ address: account, weight: "100" }] };
  const fees = { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "40" };
  const error = { code: "INVALID_VAULT_FEES" };
  await assert.rejects(new IndexClient(v5, provider).prepareCreate(account, { ...input, fees: { ...fees, weights: sample } }), error);
  for (const invalid of [undefined, fees, { ...fees, weights: sample, accumulationPercent: "40.01" },
    { ...fees, weights: [4_000, 6_001, 0, 0, 0] }, { ...fees, weights: [4_000, 5_999.5, 0.5, 0, 0] }] as const)
    await assert.rejects(client.prepareCreate(account, { ...input, fees: invalid }), error);
});

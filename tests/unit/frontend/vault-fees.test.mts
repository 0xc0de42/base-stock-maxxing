import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { type JsonRpcProvider } from "ethers";
import { parseFeeMix } from "../../../frontend/src/fusion/index/feeMechanisms.ts";
import { defaultForm } from "../../../frontend/src/fusion/core.ts";
import { IndexClient } from "../../../frontend/src/fusion/index/client.ts";
import { indexInputFromOriginalForm } from "../../../frontend/src/fusion/index/originalIndexLaunch.ts";
import type { IndexCreateInput, IndexDeployment } from "../../../frontend/src/fusion/index/types.ts";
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
const { VAULT_FEE_DEFAULTS, isFeeVault, needsFeeReview, vaultFeeQuote, vaultFeeExample, vaultFeeInput } = mod.exports;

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

test("the contract receives only the accumulation weight and unsupported selections are refused", () => {
  assert.deepEqual(vaultFeeInput({ ...VAULT_FEE_DEFAULTS,
    feeMix: [{ id: "acc", bps: 5_000 }, { id: "creator", bps: 5_000 }] }), {
    kind: "ok", value: { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "50" },
  });
  assert.equal(parseFeeMix([{ id: "buyback", bps: 10_000 }]).kind, "error");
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
  assert.equal(nestedVaultFees(buy, 0n, true).kind, "none");
  assert.deepEqual(nestedVaultFees(buy, 1_960_000n, true),
    { kind: "some", value: { childTotal: 1_960_000n, combinedTotal: 3_960_000n, effectiveBps: 396n } });
  assert.deepEqual(nestedVaultFees(sale, 2_000_000n, false),
    { kind: "some", value: { childTotal: 2_000_000n, combinedTotal: 3_960_000n, effectiveBps: 396n } });
});

test("the launch binds the reviewed fee mix and preserves the draft identity", () => {
  const form = { ...defaultForm(null), ...VAULT_FEE_DEFAULTS, draftId: "8ed18c76-b522-4c48-af56-5b3dadcc7910" };
  const first = indexInputFromOriginalForm(form, "5", 5);
  assert.ok(first.draftId);
  assert.equal(first.draftId, indexInputFromOriginalForm(form, "5").draftId);
  assert.deepEqual(first.fees, { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "70" });
  const changed = indexInputFromOriginalForm({ ...form, feeMix: [{ id: "acc", bps: 10_000 }] }, "5", 5);
  assert.equal(changed.fees?.accumulationPercent, "100");
  assert.notEqual(changed.draftId, first.draftId);
});

test("the vault derives the exact accumulation percentage from the basket leg", () => {
  for (const [bps, accumulationPercent] of [[7000,"70"], [10000,"100"], [0,"0"], [1,"0.01"], [9923,"99.23"]] as const) {
    const feeMix = [{id:"acc", bps}, {id:"creator", bps:10000-bps}] as const;
    assert.deepEqual(vaultFeeInput({buyTax:"1.01", sellTax:"10", feeMix}),
      { kind: "ok", value: {depositPercent:"1.01", withdrawalPercent:"10", accumulationPercent} });
  }
});

test("the vault refuses unsupported allocations, duplicate legs, incomplete totals and invalid weights", () => {
  const invalid = { kind: "error", error: "INVALID_VAULT_FEES" };
  for (const version of [2, 4, 6, 7]) assert.deepEqual(vaultFeeInput(VAULT_FEE_DEFAULTS, version), invalid);
  for (const feeMix of [undefined, [], [{ id: "buyback", bps: 1 }, { id: "creator", bps: 9_999 }],
    [{ id: "creator", bps: 10_000 }, { id: "creator", bps: 0 }], [{ id: "acc", bps: 9_999 }],
    [{ id: "acc", bps: 5_000 }, { id: "creator", bps: 5_001 }], [{ id: "creator", bps: -1 }, { id: "acc", bps: 10_001 }],
    [{ id: "acc", bps: 9_999.5 }, { id: "creator", bps: 0.5 }], [{ id: "creator", bps: NaN }], [{ id: "acc", bps: Infinity }]] as const)
  {
    const parsed = parseFeeMix(feeMix);
    assert.deepEqual(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, feeMix: parsed.kind === "ok" ? parsed.value : undefined }, 5), invalid);
  }
  for (const rate of ["0.99", "10.01", "4.555", "1e1", ""]) {
    assert.deepEqual(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, buyTax: rate }, 5), invalid);
    assert.deepEqual(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, sellTax: rate }, 5), invalid);
  }
});

test("vault fees conserve gross value across protocol clamps, rounding and accumulation boundaries", () => {
  for (const gross of [0n, 1n, 51n, 101n, 4_950_495n, 4_999_899n, 10n ** 24n + 1n]) {
    for (const rate of [1_000_000n, 2_000_000n, 4_999_999n, 5_000_000n, 5_000_001n, 10_000_000n]) {
      const total = gross - gross * (100_000_000n - rate) / 100_000_000n;
      const protocol = rate <= 5_000_000n ? total * 500_000n / rate : total / 10n;
      for (const bps of [0n, 1n, 3_781n, 4_000n, 7_000n, 9_999n, 10_000n]) {
        const accumulation = ((total - protocol) * bps + 9_999n) / 10_000n;
        assert.deepEqual(vaultFeeQuote(gross, rate, bps),
          { gross, total, protocol, accumulation, creator: total - protocol - accumulation });
      }
    }
  }
});

test("rounding favors basket cash and a full exit pays the remainder to the creator", () => {
  const normal = vaultFeeQuote(51n, 2_000_000n, 4_000n);
  assert.deepEqual(normal, { gross: 51n, total: 2n, protocol: 0n, accumulation: 1n, creator: 1n });
  assert.deepEqual(vaultFeeQuote(51n, 2_000_000n, 0n), { ...normal, accumulation: 0n, creator: 2n });
});

test("fee review covers current and earlier vault factories and rejects invalid fees before RPC", async () => {
  const account = "0x1111111111111111111111111111111111111111";
  const v5 = { schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5, deploymentBlock: 1,
    settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    contracts: { factory: "0x5555555555555555555555555555555555555555", implementation: account, executor: account } } as const;
  const active: IndexDeployment = { ...v5, routePolicyVersion: 1, preview: account,
    contracts: { ...v5.contracts, factory: "0x6666666666666666666666666666666666666666" },
    previousVaultDeployments: [v5] };
  const provider = testDouble<JsonRpcProvider>({ getBlock: () => assert.fail("invalid fees reached the provider") });
  const client = new IndexClient(active, provider);
  assert.equal(isFeeVault(client), true);
  assert.equal(needsFeeReview(client, active.contracts.factory), true);
  assert.equal(needsFeeReview(client, v5.contracts.factory), true);
  assert.equal(needsFeeReview(client, account), false);
  const input: IndexCreateInput = { name: "Test", symbol: "TST", description: "", budgetUsdc: "5", slippagePercent: "1",
    picks: [{ address: account, weight: "100" }] };
  const fees = { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "40" };
  for (const invalid of [{ ...fees, accumulationPercent: "100.01" }, { ...fees, depositPercent: "0.99" },
    { ...fees, withdrawalPercent: "10.01" }])
    await assert.rejects(client.prepareCreate(account, { ...input, fees: invalid }), /Fees must be/);
});

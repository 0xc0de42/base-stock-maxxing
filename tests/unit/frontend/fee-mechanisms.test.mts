import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { LAUNCH_DRAFT, persistLaunchDraft, readLaunchDraft, restoreLaunchDraft } from "../../../frontend/src/fusion/create/launchDraft.ts";
import { defaultForm } from "../../../frontend/src/fusion/core.ts";
import { identityMetadata } from "../../../frontend/src/fusion/live/launchMetadata.ts";
import { vaultFeeInput, VAULT_FEE_DEFAULTS } from "../../../frontend/src/fusion/index/vaultFees.ts";
import { strategyFeeQuote } from "../../../frontend/src/fusion/index/feePolicy.ts";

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
const { DEFAULT_FEE_MIX, feeMechanismStatus, feeMixAmounts, feeMixSplit, parseFeeMix, strategyCreditState, toggleFeeMechanism } = mod.exports;

test("a mix maps to the accumulation weight and a creator claim that includes every preview weight", () => {
  assert.deepEqual(feeMixSplit(DEFAULT_FEE_MIX), { kind: "ok", value: { accumulationBps: 7_000, creatorClaimBps: 3_000, previewBps: 0 } });
  assert.deepEqual(feeMixSplit([{ id: "avantis", bps: 2_500 }, { id: "acc", bps: 6_000 }, { id: "buyback", bps: 1_500 }]),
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
  assert.deepEqual(toggleFeeMechanism(removed, "avantis"), [{ id: "acc", bps: 7_000 }, { id: "avantis", bps: 3_000 }]);
  assert.deepEqual(toggleFeeMechanism(DEFAULT_FEE_MIX, "buyback"), [...DEFAULT_FEE_MIX, { id: "buyback", bps: 0 }]);
});

test("example amounts keep the contract's accumulation and divide the creator claim exactly by weight", () => {
  const mix = [{ id: "acc", bps: 4_000 }, { id: "creator", bps: 3_000 }, { id: "avantis", bps: 2_000 }, { id: "buyback", bps: 1_000 }] as const;
  const amounts = feeMixAmounts(mix, { accumulation: 720_000n, creator: 1_080_001n });
  assert.equal(amounts.get("acc"), 720_000n);
  assert.equal(amounts.get("creator"), 540_000n);
  assert.equal(amounts.get("avantis"), 360_000n);
  assert.equal(amounts.get("buyback"), 180_001n);
  assert.equal([...amounts.values()].reduce((sum, value) => sum + value, 0n), 1_800_001n);
  assert.equal(feeMixAmounts([{ id: "acc", bps: 10_000 }, { id: "creator", bps: 0 }], { accumulation: 5n, creator: 0n }).has("creator"), false);
});

test("stored drafts restore a mix still being filled but drop malformed or contradictory ones", () => {
  assert.deepEqual(parseFeeMix([{ id: "acc", bps: 5_000 }]), { kind: "ok", value: [{ id: "acc", bps: 5_000 }] });
  for (const value of [undefined, "acc", [null], [{ id: "acc" }], [{ id: "hlp", bps: 100 }], [{ id: "acc", bps: "7000" }],
    [{ id: "acc", bps: 9_000 }, { id: "creator", bps: 2_000 }]])
    assert.deepEqual(parseFeeMix(value), {kind: "error", error: "FEE_MIX_INVALID"}, JSON.stringify(value));
});

test("drafts saved with a removed venue are rejected rather than reassigned", () => {
  for (const id of ["lighter", "hyperliquid", "revvy"]) {
    for (const version of [5, 6]) {
      assert.deepEqual(parseFeeMix([{ id, bps: 0 }], version), {kind: "error", error: "FEE_MIX_INVALID"}, id);
      assert.deepEqual(feeMixSplit([{ id: "acc", bps: 5_000 }, { id, bps: 5_000 }] as never, version),
        { kind: "error", error: "FEE_MIX_INVALID" });
    }
  }
});

test("the selected deployment determines preview, allocation and unsupported mechanisms", () => {
  for (const id of ["acc", "creator"] as const) {
    assert.equal(feeMechanismStatus(id), "live");
    assert.equal(feeMechanismStatus(id, 6), "live");
  }
  for (const id of ["avantis", "buyback"] as const) {
    assert.equal(feeMechanismStatus(id, 6), id === "buyback" ? "unsupported" : "allocation");
    assert.equal(feeMechanismStatus(id), "preview");
    assert.equal(feeMechanismStatus(id, 5), "preview");
    assert.equal(feeMechanismStatus(id, 2), "unsupported");
    assert.equal(feeMechanismStatus(id, 7), "unsupported");
  }
});

test("allocator reads preserve zero credit and paused balances without inventing a missing amount", () => {
  assert.deepEqual(strategyCreditState("avantis", 5, "loading"), { status: "unsupported" });
  assert.deepEqual(strategyCreditState("buyback", 6, "loading"), { status: "unsupported" });
  assert.deepEqual(strategyCreditState("avantis", 6, "loading"), { status: "loading" });
  assert.deepEqual(strategyCreditState("avantis", 6, { idle: 0n, paused: false }), { status: "available", idle: 0n });
  assert.deepEqual(strategyCreditState("avantis", 6, { idle: 32n, paused: true }), { status: "paused", idle: 32n });
  for (const read of ["unavailable", { idle: undefined, paused: false }, { idle: "0", paused: true },
    { idle: -1n, paused: false }, { idle: 1n, paused: undefined }] as const)
    assert.deepEqual(strategyCreditState("avantis", 6, read), { status: "unavailable" });
});

test("V6 canonicalizes a complete mix and displays the quoted credits without dividing the creator fee again", () => {
  const mix = [{ id: "avantis", bps: 5_000 }, { id: "creator", bps: 1_000 }, { id: "acc", bps: 4_000 }] as const;
  // Reserved legacy V6 slots stay zero.
  const weights = [4_000, 1_000, 5_000, 0, 0] as const;
  const quote = strategyFeeQuote(4_999_899n, 2_000_000n, weights);
  for (const selection of [mix, [...mix].reverse()]) {
    assert.deepEqual(feeMixSplit(selection, 6), {
      kind: "ok", value: { accumulationBps: 4_000, creatorClaimBps: 1_000, previewBps: 0, weights },
    });
    assert.deepEqual(Object.fromEntries(feeMixAmounts(selection, quote)), {
      acc: 30_000n, creator: 7_499n, avantis: 37_500n,
    });
  }
  const exit = strategyFeeQuote(5_000_000n, 2_000_000n, [4_000, 0, 6_000, 0, 0], true);
  assert.deepEqual(Object.fromEntries(feeMixAmounts([{ id: "acc", bps: 4_000 }, { id: "avantis", bps: 6_000 }], exit)),
    { acc: 0n, creator: 30_000n, avantis: 45_000n });
});

test("restored fee selections never change between V5 previews and V6 allocations implicitly", () => {
  const form = { name: "Portfolio", picks: [], buyTax: "2", sellTax: "3", feeMix: [{ id: "avantis", bps: 10_000 }] };
  assert.deepEqual(restoreLaunchDraft({ form }, 5)?.form.feeMix, form.feeMix);
  assert.deepEqual(restoreLaunchDraft({ executionVersion: 6, form }, 6)?.form.feeMix, form.feeMix);
  for (const [saved, target] of [[undefined, 6], [5, 6], [6, 5], [7, 6], ["6", 6]] as const) {
    const restored = restoreLaunchDraft({ executionVersion: saved, form }, target);
    assert.equal(restored?.form.name, form.name);
    assert.deepEqual(restored?.form.feeMix, []);
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, ...restored?.form }, target).kind, "error");
  }
});

test("the wizard's versioned storage key restores its own draft and rejects conflicting fee versions", t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const v5 = LAUNCH_DRAFT + ":test:vault-v5";
  const v6 = LAUNCH_DRAFT + ":test:vault-v6";
  const form = { picks: [], buyTax: "2", sellTax: "3", feeMix: [{ id: "avantis", bps: 10_000 }] };
  const drafts = new Map([[v5, JSON.stringify({ form })], [v6, JSON.stringify({ form })]]);
  Reflect.set(globalThis, "window", { localStorage: { getItem: (key: string) => drafts.get(key) ?? null } });
  assert.deepEqual(readLaunchDraft(v5)?.form.feeMix, form.feeMix);
  assert.deepEqual(readLaunchDraft(v6)?.form.feeMix, form.feeMix);
  assert.equal(readLaunchDraft(v5, 6), null);
  drafts.set(v6, JSON.stringify({ form, executionVersion: 5 }));
  assert.deepEqual(readLaunchDraft(v6)?.form.feeMix, []);
  drafts.set(v6, JSON.stringify({ form: { ...form, feeMix: [{ id: "buyback", bps: 10_000 }] } }));
  assert.deepEqual(readLaunchDraft(v6)?.form.feeMix, []);
});

test("V6 draft storage pressure never substitutes a launch without its identity image", t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const key = LAUNCH_DRAFT + ":test:vault-v6";
  const form = { ...defaultForm(null), ...VAULT_FEE_DEFAULTS, draftId: crypto.randomUUID(),
    image: "", imagePreview: "data:image/png;base64,AABB" };
  const draft = { form, selectedAssets: {}, total: "5", symbolEdited: true };
  const drafts = new Map<string, string>();
  let limit = JSON.stringify({ ...draft, selectedAssets: undefined }).length;
  Reflect.set(globalThis, "window", { localStorage: {
    getItem: (key: string) => drafts.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > limit) throw new DOMException("Full", "QuotaExceededError");
      drafts.set(key, value);
    },
    removeItem: (key: string) => drafts.delete(key),
  } });
  assert.equal(persistLaunchDraft(key, draft), "saved");
  const restored = readLaunchDraft(key);
  assert.equal(restored?.form.draftId, form.draftId);
  assert.equal(identityMetadata({ ...defaultForm(null), ...restored?.form }), identityMetadata(form));
  limit = 1;
  assert.equal(persistLaunchDraft(key, { ...draft, form: { ...form, name: "Updated" } }), "session");
  assert.equal(readLaunchDraft(key), null);
});

test("V6 preserves a work in progress but malformed draft fees cannot fall back to launch defaults", () => {
  const partial = [{ id: "avantis", bps: 4_000 }];
  const restore = (feeMix: unknown) => restoreLaunchDraft({
    executionVersion: 6, form: { picks: [], buyTax: "1", sellTax: "10", feeMix },
  }, 6)?.form;
  assert.deepEqual(restore(partial)?.feeMix, partial);
  for (const mix of [partial, undefined, [null], [{ id: "hlp", bps: 10_000 }], [{ id: "buyback", bps: 10_000 }],
    [{ id: "lighter", bps: 10_000 }], [{ id: "hyperliquid", bps: 10_000 }], [{ id: "revvy", bps: 10_000 }],
    [{ id: "avantis", bps: 1 }, { id: "avantis", bps: 9_999 }], [{ id: "acc", bps: 10_001 }]]) {
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, ...restore(mix) }, 6).kind, "error");
  }
  const missingRates = restoreLaunchDraft({ executionVersion: 6, form: { picks: [], feeMix: DEFAULT_FEE_MIX } }, 6);
  assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, ...missingRates?.form }, 6).kind, "error");
});

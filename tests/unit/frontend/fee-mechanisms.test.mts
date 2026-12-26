import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { LAUNCH_DRAFT, persistLaunchDraft, readLaunchDraft, restoreLaunchDraft } from "../../../frontend/src/fusion/create/launchDraft.ts";
import { defaultForm } from "../../../frontend/src/fusion/core.ts";
import { identityMetadata } from "../../../frontend/src/fusion/live/launchMetadata.ts";
import { vaultFeeInput, VAULT_FEE_DEFAULTS } from "../../../frontend/src/fusion/index/vaultFees.ts";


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
const { DEFAULT_FEE_MIX, FEE_MECHANISM_IDS, feeMixAmounts, feeMixSplit, parseFeeMix, toggleFeeMechanism } = mod.exports;

test("a mix maps to the accumulation weight and the creator claim", () => {
  assert.deepEqual(feeMixSplit(DEFAULT_FEE_MIX), { kind: "ok", value: { accumulationBps: 7_000, creatorClaimBps: 3_000 } });
  // A selected mechanism at zero is a valid choice, not a missing one.
  assert.deepEqual(feeMixSplit([{ id: "acc", bps: 0 }, { id: "creator", bps: 10_000 }]),
    { kind: "ok", value: { accumulationBps: 0, creatorClaimBps: 10_000 } });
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
  assert.deepEqual(toggleFeeMechanism(removed, "creator"), DEFAULT_FEE_MIX);
  assert.deepEqual(toggleFeeMechanism([{id: "acc", bps: 10_000}], "creator"), [{id: "acc", bps: 10_000}, {id: "creator", bps: 0}]);
});

test("example amounts display the vault's exact basket and creator credits", () => {
  const mix = [{ id: "acc", bps: 4_000 }, { id: "creator", bps: 6_000 }] as const;
  const amounts = feeMixAmounts(mix, { accumulation: 720_000n, creator: 1_080_001n });
  assert.equal(amounts.get("acc"), 720_000n);
  assert.equal(amounts.get("creator"), 1_080_001n);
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

test("the picker offers only the two fee destinations supported by the plain vault", () => {
  assert.deepEqual(FEE_MECHANISM_IDS, ["acc", "creator"]);
});

test("incompatible saved fees require a new choice without losing the identity", () => {
  const form = { name: "Portfolio", picks: [], buyTax: "2", sellTax: "3", feeMix: [{ id: "buyback", bps: 10_000 }] };
  for (const saved of [undefined, 5, 7, "5"]) {
    const restored = restoreLaunchDraft({ executionVersion: saved, form }, 5);
    assert.equal(restored?.form.name, form.name);
    assert.deepEqual(restored?.form.feeMix, []);
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, ...restored?.form }).kind, "error");
  }
});

test("the wizard's versioned storage key restores its own draft and rejects conflicting fee versions", t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const v5 = LAUNCH_DRAFT + ":test:vault-v5";
  const form = { picks: [], buyTax: "2", sellTax: "3", feeMix: DEFAULT_FEE_MIX };
  const drafts = new Map([[v5, JSON.stringify({ form })]]);
  Reflect.set(globalThis, "window", { localStorage: { getItem: (key: string) => drafts.get(key) ?? null } });
  assert.deepEqual(readLaunchDraft(v5)?.form.feeMix, form.feeMix);
  assert.equal(readLaunchDraft(v5, 7), null);
  drafts.set(v5, JSON.stringify({ form, executionVersion: 7 }));
  assert.deepEqual(readLaunchDraft(v5)?.form.feeMix, []);
  drafts.set(v5, JSON.stringify({ form: { ...form, feeMix: [{ id: "buyback", bps: 10_000 }] } }));
  assert.deepEqual(readLaunchDraft(v5)?.form.feeMix, []);
});

test("vault draft storage pressure never substitutes a launch without its identity image", t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const key = LAUNCH_DRAFT + ":test:vault-v5";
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

test("the vault preserves a work in progress but malformed draft fees cannot fall back to launch defaults", () => {
  const partial = [{ id: "creator", bps: 4_000 }];
  const restore = (feeMix: unknown) => restoreLaunchDraft({
    executionVersion: 5, form: { picks: [], buyTax: "1", sellTax: "10", feeMix },
  }, 5)?.form;
  assert.deepEqual(restore(partial)?.feeMix, partial);
  for (const mix of [partial, undefined, [null], [{ id: "hlp", bps: 10_000 }], [{ id: "buyback", bps: 10_000 }],
    [{ id: "lighter", bps: 10_000 }], [{ id: "hyperliquid", bps: 10_000 }], [{ id: "revvy", bps: 10_000 }],
    [{ id: "creator", bps: 1 }, { id: "creator", bps: 9_999 }], [{ id: "acc", bps: 10_001 }]]) {
    assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, ...restore(mix) }, 5).kind, "error");
  }
  const missingRates = restoreLaunchDraft({ executionVersion: 5, form: { picks: [], feeMix: DEFAULT_FEE_MIX } }, 5);
  assert.equal(vaultFeeInput({ ...VAULT_FEE_DEFAULTS, ...missingRates?.form }, 5).kind, "error");
});

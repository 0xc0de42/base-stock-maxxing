import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { none, some } from "@fusion/catalog-contracts";
import { emptyCombinedDraft, restoreCombinedDraft } from "../../../frontend/src/fusion/combined/draft.ts";
import { defaultForm } from "../../../frontend/src/fusion/core.ts";
import { LAUNCH_DRAFT, persistLaunchDraft, readLaunchDraft } from "../../../frontend/src/fusion/create/launchDraft.ts";
import { DESIGN_DEFAULTS } from "../../../frontend/src/fusion/design/config.ts";
import { savedDesign } from "../../../frontend/src/fusion/design/savedDesign.ts";
import { QUICK_BUY_DEFAULTS, savedQuickBuySettings } from "../../../frontend/src/fusion/discover/quickBuySettings.ts";
import { readSaved, removeSaved, saveJson, saveText } from "../../../frontend/src/fusion/shell/storage.ts";

/** Gives the test a browser window with this `localStorage`. */
function browser(t: TestContext, localStorage: PropertyDescriptor) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.defineProperty({}, "localStorage", localStorage),
  });
}

const refuse = (name: string) => () => {
  throw new DOMException("denied", name);
};
/** How browsers block storage: the property throws, there is none, or each call throws. */
const BLOCKED: Record<string, PropertyDescriptor> = {
  "the property throws": { get: refuse("SecurityError") },
  "there is no storage": { value: null },
  "every call throws": {
    value: {
      getItem: refuse("SecurityError"),
      setItem: refuse("SecurityError"),
      removeItem: refuse("SecurityError"),
    },
  },
};

const launchDraft = () => ({
  form: { ...defaultForm(null), name: "Mix", draftId: crypto.randomUUID() },
  selectedAssets: {},
  total: "5",
  poolPct: 0,
  symbolEdited: true,
});

for (const [how, storage] of Object.entries(BLOCKED)) {
  test(`storage is blocked because ${how}: nothing counts as saved, and saving says that it failed`, (t) => {
    browser(t, storage);
    assert.deepEqual(readSaved("key"), none());
    assert.equal(saveText("key", "text"), false);
    assert.equal(saveJson("key", { a: 1 }), false);
    assert.doesNotThrow(() => removeSaved("key"));
  });

  test(`storage is blocked because ${how}: drafts start fresh and settings get their defaults`, (t) => {
    browser(t, storage);
    assert.deepEqual(restoreCombinedDraft(readSaved("key")), {
      draft: emptyCombinedDraft(),
      labels: {},
      restored: "none",
    });
    for (const key of [LAUNCH_DRAFT, `${LAUNCH_DRAFT}:test:vault-v6`]) {
      assert.equal(readLaunchDraft(key), null);
      assert.equal(persistLaunchDraft(key, launchDraft()), "session");
    }
    assert.deepEqual(savedQuickBuySettings(readSaved("key")), QUICK_BUY_DEFAULTS);
    assert.deepEqual(savedDesign(readSaved), DESIGN_DEFAULTS);
  });
}

/** Working storage that refuses texts longer than `limit`. */
function storage(t: TestContext, limit = Infinity) {
  const saved = new Map<string, string>();
  browser(t, {
    value: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, text: string) =>
        text.length > limit ? refuse("QuotaExceededError")() : saved.set(key, text),
      removeItem: (key: string) => saved.delete(key),
    },
  });
  return saved;
}

test("what is saved is read again until it is removed, and empty text counts as nothing", (t) => {
  const saved = storage(t);
  assert.deepEqual(readSaved("key"), none());
  assert.equal(saveText("key", "text"), true);
  assert.deepEqual(readSaved("key"), some("text"));
  assert.equal(saveJson("key", { a: 1 }), true);
  assert.deepEqual(readSaved("key"), some('{"a":1}'));
  removeSaved("key");
  assert.equal(saved.size, 0);
  assert.equal(saveText("key", ""), true);
  assert.deepEqual(readSaved("key"), none());
});

test("full storage keeps what it had, and saving says that it failed", (t) => {
  storage(t, 4);
  assert.equal(saveText("key", "text"), true);
  assert.equal(saveText("key", "longer"), false);
  assert.deepEqual(readSaved("key"), some("text"));
});

test("a value that JSON can't hold isn't saved: a launch draft with pool reserves lasts for this visit", (t) => {
  const saved = storage(t);
  assert.equal(saveJson("key", { reserve: 1n }), false);
  const draft = launchDraft();
  assert.equal(persistLaunchDraft(LAUNCH_DRAFT, draft), "saved");
  saved.clear();
  const asset = {
    address: "0x00000000000000000000000000000000000000a1",
    symbol: "A",
    nameKey: "",
    group: "graduate",
  } as const;
  const selectedAssets = { [asset.address]: { ...asset, pool: { asset: 1n, quote: 1n } } };
  assert.equal(persistLaunchDraft(LAUNCH_DRAFT, { ...draft, selectedAssets }), "session");
  assert.equal(saved.size, 0);
});

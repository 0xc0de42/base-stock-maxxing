import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "@fusion/catalog-contracts";
import { combinedDraftKey, emptyCombinedDraft, parseCombinedDraft, restoreCombinedDraft, serializeCombinedDraft }
  from "../../../frontend/src/fusion/combined/draft.js";
import type { CombinedDraft } from "../../../frontend/src/fusion/combined/types.js";

const nvda = "0x00000000000000000000000000000000000000a1", aapl = "0x00000000000000000000000000000000000000b2";
const draft: CombinedDraft = {
  name: "Robot Basket", symbol: "ROBOT", description: "Machines", links: { website: "https://robot.example" },
  image: { kind: "published", uri: "ipfs://robot", preview: "data:image/png;base64,AAAA" },
  stocks: [{ address: nvda, weightBps: 5000 }, { address: aapl, weightBps: 4000 }], quote: some(nvda),
  funding: { kind: "custom", text: "250.5" }, fee: { kind: "preset", bps: 200 }, slippage: { kind: "policy-default" },
};
const labels = { [nvda]: { address: nvda, symbol: "NVDAc", name: "NVIDIA", logoURI: "/cstocks/nvda.png" } } as const;
const stored = (value: CombinedDraft, keepPreview = true) => JSON.parse(serializeCombinedDraft(value, labels, { keepPreview })) as unknown;

test("a combined draft round-trips through storage, including the chosen quote and symbolic defaults", () => {
  const restored = restoreCombinedDraft(some(serializeCombinedDraft(draft, labels, { keepPreview: true })));
  assert.equal(restored.restored, "restored");
  assert.deepEqual(restored.draft, draft);
  assert.deepEqual(restored.labels, labels);
  assert.deepEqual(parseCombinedDraft(stored(emptyCombinedDraft())), { kind: "ok", value: emptyCombinedDraft() });
});

test("dropping the image preview for storage quota keeps the published image", () => {
  const parsed = parseCombinedDraft(stored(draft, false));
  assert.equal(parsed.kind, "ok");
  assert.deepEqual(parsed.kind === "ok" && parsed.value.image, { kind: "published", uri: "ipfs://robot", preview: "" });
});

test("legacy drafts, other versions and malformed values are discarded rather than migrated", () => {
  const legacy = JSON.stringify({ form: { name: "Old", picks: [] }, total: "850", poolPct: 20, symbolEdited: false });
  assert.deepEqual(restoreCombinedDraft(some(legacy)), { draft: emptyCombinedDraft(), labels: {}, restored: "discarded" });
  assert.deepEqual(parseCombinedDraft({ version: 2, draft }), { kind: "error", error: { code: "UNSUPPORTED_VERSION", version: 2 } });
  assert.equal(restoreCombinedDraft(some("{")).restored, "discarded");
  const bad = (patch: Record<string, unknown>) => parseCombinedDraft({ version: 1, draft: { ...draft, ...patch } }).kind;
  assert.equal(bad({ stocks: [{ address: "0x1234", weightBps: 100 }] }), "error");
  assert.equal(bad({ stocks: [{ address: nvda, weightBps: 10_001 }] }), "error");
  assert.equal(bad({ stocks: [{ address: nvda, weightBps: 1 }, { address: nvda.toUpperCase().replace("0X", "0x"), weightBps: 1 }] }), "error");
  assert.equal(bad({ quote: { kind: "some", value: "nvda" } }), "error");
  assert.equal(bad({ links: { telegram: 7 } }), "error");
  assert.equal(bad({ links: { tiktok: "https://x.example" } }), "error");
  assert.equal(bad({ image: { kind: "published", uri: "http://insecure.example/x.png", preview: "" } }), "error");
  assert.equal(bad({ fee: { kind: "preset", bps: 2.5 } }), "error");
  assert.equal(bad({ funding: 100 }), "error");
  assert.equal(bad({ quote: none() }), "ok");
});

test("display labels are hints: a bad label is dropped without discarding the draft", () => {
  const raw = stored(draft) as { labels: Record<string, unknown> };
  raw.labels[nvda] = { address: aapl, symbol: "NVDAc", name: "NVIDIA" };
  raw.labels[aapl] = { address: aapl, symbol: "AAPLc", name: "Apple", logoURI: "javascript:alert(1)" };
  const restored = restoreCombinedDraft(some(JSON.stringify(raw)));
  assert.equal(restored.restored, "restored");
  assert.deepEqual(restored.labels, { [aapl]: { address: aapl, symbol: "AAPLc", name: "Apple" } });
});

test("drafts are scoped to the wallet and deployment scope", () => {
  assert.equal(combinedDraftKey("31337:0xabc:public:31337"), "fusion.launch.combined:31337:0xabc:public:31337");
  assert.equal(combinedDraftKey(undefined), "fusion.launch.combined");
});

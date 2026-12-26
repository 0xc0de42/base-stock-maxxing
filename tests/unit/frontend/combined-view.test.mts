import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "@fusion/catalog-contracts";
import { ALL_FIELDS, canEnter, quoteUpdate, quoteView, reviewCta, shownIssues, stepReady, touchedBy, type QuoteView } from "../../../frontend/src/fusion/combined/view.js";
import type { DraftIssue, PreparedLaunch, StockEligibility } from "../../../frontend/src/fusion/combined/types.js";

const NVDA = { address: "0x00000000000000000000000000000000000000a1", symbol: "NVDAc" } as const;
const AAPL = { address: "0x00000000000000000000000000000000000000b2", symbol: "AAPLc" } as const;
const stocks = [{ address: NVDA.address, weightBps: 5000 }, { address: AAPL.address, weightBps: 4000 }];
const supported: Record<string, StockEligibility> = { [NVDA.address]: { status: "supported", canQuote: true }, [AAPL.address]: { status: "supported", canQuote: true } };

test("the quote control is read-only for one candidate, a choice for several, and explains an empty result", () => {
  assert.deepEqual(quoteView({ stocks: [], quote: none() }, [], {}), { kind: "empty" });
  assert.deepEqual(quoteView({ stocks, quote: none() }, [], { [NVDA.address]: { status: "checking" } }), { kind: "checking" });
  assert.deepEqual(quoteView({ stocks, quote: none() }, [], supported), { kind: "none" });
  assert.deepEqual(quoteView({ stocks, quote: none() }, [NVDA], supported), { kind: "fixed", token: NVDA });
  assert.deepEqual(quoteView({ stocks, quote: some(AAPL.address) }, [NVDA, AAPL], supported), { kind: "choose", candidates: [NVDA, AAPL], selected: some(AAPL.address) });
  // A stored quote that is no longer a candidate is not shown as selected.
  assert.deepEqual(quoteView({ stocks, quote: some("0x00000000000000000000000000000000000000c3") }, [NVDA, AAPL], supported),
    { kind: "choose", candidates: [NVDA, AAPL], selected: none() });
});

test("a basket still being checked never settles on the candidates checked so far", () => {
  const pending: Record<string, StockEligibility> = { ...supported, [AAPL.address]: { status: "checking" } };
  // One settled candidate is not yet a fixed quote while another stock may also qualify.
  assert.deepEqual(quoteView({ stocks, quote: none() }, [NVDA], pending), { kind: "checking" });
  // A quote the user already holds stays selectable while new stocks are checked.
  assert.deepEqual(quoteView({ stocks, quote: some(NVDA.address) }, [NVDA], pending), { kind: "choose", candidates: [NVDA], selected: some(NVDA.address) });
  assert.deepEqual(quoteUpdate({ kind: "checking" }, some("0x00000000000000000000000000000000000000c3"), some(NVDA.address), "user"), { kind: "keep" });
});

test("the suggestion follows only wizard-set quotes; removing a quote requires a new choice", () => {
  const choose = (selected = none<`0x${string}`>()): QuoteView => ({ kind: "choose", candidates: [NVDA, AAPL], selected });
  assert.deepEqual(quoteUpdate(choose(), none(), some(NVDA.address), "auto"), { kind: "set", quote: NVDA.address });
  // A single-candidate quote set by the wizard moves to the suggestion when a better candidate joins.
  assert.deepEqual(quoteUpdate(choose(some(AAPL.address)), some(AAPL.address), some(NVDA.address), "auto"), { kind: "set", quote: NVDA.address });
  assert.deepEqual(quoteUpdate(choose(some(AAPL.address)), some(AAPL.address), some(NVDA.address), "user"), { kind: "keep" });
  assert.deepEqual(quoteUpdate(choose(), some("0x00000000000000000000000000000000000000c3"), some(NVDA.address), "user"), { kind: "invalidate" });
  assert.deepEqual(quoteUpdate(choose(), some("0x00000000000000000000000000000000000000c3"), some(NVDA.address), "auto"), { kind: "invalidate" });
  assert.deepEqual(quoteUpdate(choose(), none(), some(NVDA.address), "invalidated"), { kind: "keep" });
  // A suggestion outside the candidates is ignored.
  assert.deepEqual(quoteUpdate(choose(), none(), some("0x00000000000000000000000000000000000000c3"), "auto"), { kind: "keep" });
  assert.deepEqual(quoteUpdate({ kind: "fixed", token: AAPL }, some(NVDA.address), none(), "invalidated"), { kind: "set", quote: AAPL.address });
  assert.deepEqual(quoteUpdate({ kind: "fixed", token: AAPL }, some(`0x${AAPL.address.slice(2).toUpperCase()}` as const), none(), "user"), { kind: "keep" });
});

test("a step opens only when every earlier step is clear", () => {
  const fixed: QuoteView = { kind: "fixed", token: NVDA };
  const issues: DraftIssue[] = [{ field: "name", code: "REQUIRED", message: "Name is required." }];
  assert.equal(stepReady({ step: "identity", issues, draft: { stocks, quote: none() }, eligibility: supported, quote: fixed }), false);
  assert.equal(stepReady({ step: "identity", issues: [], draft: { stocks, quote: none() }, eligibility: supported, quote: fixed }), true);
  assert.equal(stepReady({ step: "basket", issues: [], draft: { stocks: [], quote: none() }, eligibility: {}, quote: { kind: "empty" } }), false);
  assert.equal(stepReady({ step: "basket", issues: [], draft: { stocks, quote: none() }, eligibility: { ...supported, [AAPL.address]: { status: "unavailable", reason: "No route", retryable: false } }, quote: fixed }), false);
  assert.equal(stepReady({ step: "basket", issues: [], draft: { stocks, quote: none() }, eligibility: supported, quote: { kind: "choose", candidates: [NVDA, AAPL], selected: none() } }), false);
  assert.equal(stepReady({ step: "basket", issues: [], draft: { stocks, quote: none() }, eligibility: supported, quote: fixed }), true);
  assert.equal(canEnter(2, step => step !== "basket"), false);
  assert.equal(canEnter(1, step => step !== "basket"), true);
});

test("review actions follow the transaction journal and never offer a second launch for a pending receipt", () => {
  const prepared = {} as PreparedLaunch;
  assert.deepEqual(reviewCta({ step: "wallet", need: "connect" }), { label: "wallet.connect", action: "connect", busy: false, icon: "wallet" });
  assert.equal(reviewCta({ step: "wallet", need: "switch-network" }).action, "switch");
  assert.equal(reviewCta({ step: "ready" }).action, "prepare");
  assert.equal(reviewCta({ step: "prepared", prepared, approval: "required", notice: none() }).action, "approve");
  assert.equal(reviewCta({ step: "prepared", prepared, approval: "not-needed", notice: none() }).action, "submit");
  assert.equal(reviewCta({ step: "stale", prepared, cause: "expired" }).action, "prepare");
  for (const step of ["approving", "signing"] as const) assert.deepEqual(reviewCta({ step, prepared }).busy, true);
  for (const step of ["confirming", "verifying"] as const) assert.equal(reviewCta({ step, prepared, hash: "0x1" }).action, "none");
  assert.equal(reviewCta({ step: "pending", hash: "0x1", reason: "Receipt unavailable" }).action, "check-status");
  assert.equal(reviewCta({ step: "failed", message: "Rejected", recover: "check-status" }).action, "check-status");
  assert.equal(reviewCta({ step: "failed", message: "Rejected", recover: "prepare" }).action, "prepare");
  assert.equal(reviewCta({ step: "blocked", reason: "Policy unavailable" }).action, "none");
  assert.equal(reviewCta({ step: "verified", launch: { chainId: 1, factory: NVDA.address, portfolio: NVDA.address, community: AAPL.address, quote: NVDA.address, transaction: "0x2" } }).action, "open");
});

test("issues appear only for fields the user changed, and stock edits cover their weights", () => {
  const issues: DraftIssue[] = [
    { field: "name", code: "NAME_REQUIRED", message: "Enter a name." },
    { field: "weights", code: "WEIGHTS_TOTAL", message: "Allocate the rest." },
  ];
  assert.deepEqual(shownIssues(issues, new Set()), []);
  assert.deepEqual(touchedBy({ stocks: [] }), ["stocks", "weights"]);
  assert.deepEqual(shownIssues(issues, new Set(touchedBy({ stocks: [] }))).map(issue => issue.code), ["WEIGHTS_TOTAL"]);
  assert.deepEqual(touchedBy({ name: "Robot", symbol: "ROBOT" }), ["name", "symbol"]);
  assert.equal(shownIssues(issues, new Set(ALL_FIELDS)).length, 2);
});

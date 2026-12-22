import test from "node:test";
import assert from "node:assert/strict";
import { parseDisplayedAmount } from "../../helpers/browser-amount.mts";

test("fork amount evidence retains raw precision without accepting display overstatement", () => {
  assert.equal(parseDisplayedAmount("24821.068039703619707907 QACHILD", "24,821.068 QACHILD", "QACHILD", 18),
    24821068039703619707907n);
  assert.throws(() => parseDisplayedAmount("24821.068039703619707907 QACHILD", "24,821.069 QACHILD", "QACHILD", 18));
  assert.throws(() => parseDisplayedAmount("24821.068039703619707907 QACHILD", "24,820.068 QACHILD", "QACHILD", 18));
});

test("fork amount evidence rejects mismatched units and unsupported precision", () => {
  assert.throws(() => parseDisplayedAmount("0.097501 USDC", "0.09 USDT", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.097501 USDT", "0.09 USDC", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.0975011 USDC", "0.09 USDC", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.097501 USDC", "0.0975010 USDC", "USDC", 6));
});

test("fork amount evidence rejects false zero and invalid sub-unit bounds", () => {
  assert.equal(parseDisplayedAmount("0.000002 USDC", "<0.01 USDC", "USDC", 6), 2n);
  assert.throws(() => parseDisplayedAmount("0 USDC", "<0.01 USDC", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.01 USDC", "<0.01 USDC", "USDC", 6));
  assert.throws(() => parseDisplayedAmount("0.000002 USDC", "0 USDC", "USDC", 6));
});

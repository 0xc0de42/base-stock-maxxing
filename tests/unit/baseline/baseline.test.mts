import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "@fusion/catalog-contracts";
import { budgets } from "../../../scripts/baseline/budgets.mts";
import { capture } from "../../../scripts/baseline/capture.mts";
import { compare, inWindow, latency, parseReport, type Report } from "../../../scripts/baseline/evidence.mts";
import fixture from "./reference.json" with { type: "json" };

function reference(): Report {
  const parsed = parseReport(fixture);
  assert.equal(parsed.kind, "ok");
  return parsed.value;
}

test("the fixed offline workload reproduces the reviewed stock, eligibility, balance, history and HTTP evidence", async () => {
  const current = await capture();
  assert.equal(current.kind, "ok");
  assert.equal(compare(reference(), current.value).kind, "ok");
  const { evidence, metrics } = current.value;
  assert.deepEqual(evidence.stocks.pages, [50, 50, 36]);
  assert.equal(evidence.stocks.rows.filter((s) => s.purchase === "unverified").length, 41);
  assert.equal(evidence.stocks.rows.filter((s) => s.purchase === "route-unavailable").length, 95);
  assert.deepEqual(evidence.clanker.passed, { exact: true, text: true, probes: 1 });
  assert.deepEqual(evidence.clanker.saleFailed, { exact: false, text: false, probes: 1 });
  assert.deepEqual(evidence.clanker.outside, { exact: false, probes: 0 });
  assert.equal(evidence.vaults.length, 3);
  assert.deepEqual(evidence.platformVolume24hUsdc, some("3.0"));
  assert.deepEqual(evidence.funderSettlementRaw, some("10000000"));
  assert.ok(evidence.vaults.every((v) => v.mark.backing.kind === "some" && v.points.length === 1));
  assert.ok(evidence.vaults.some((v) => v.holdings.some((h) => h.kind === "child")));
  assert.ok(metrics.providerCalls.call > 0);
  assert.equal(metrics.stockLoad.warmMs.length, 20);
});

test("wrong heads, truncated stock pages, invalid amounts and unreviewed metadata fail without echoing input", () => {
  const changes: Array<(r: Report) => void> = [
    (r) => {
      r.evidence.scope.head.hash = "0x" + "f".repeat(64);
    },
    (r) => {
      r.evidence.scope.factories[0].start.number = r.evidence.scope.pin.number;
    },
    (r) => {
      r.evidence.stocks.rows.pop();
    },
    (r) => {
      r.evidence.stocks.rows[1] = r.evidence.stocks.rows[0];
    },
    (r) => {
      r.evidence.vaults[0].mark.backing = some({ n: "1", d: "0" });
    },
    (r) => {
      r.evidence.vaults[0].supply = some(String(2n ** 256n));
    },
    (r) => {
      r.evidence.clanker.cutoffExclusive--;
    },
    (r) => {
      r.metrics.stockLoad.warmMs[0] = -1;
    },
    (r) => {
      Object.assign(r.evidence.health.body, { auth: "secret" });
    },
    (r) => {
      Object.assign(r.evidence.clanker, { legacyAddresses: [], total: 0 });
    },
    (r) => {
      Object.assign(r.evidence.vaults[0], { wallet: "secret" });
    },
  ];
  for (const change of changes) {
    const input = reference();
    change(input);
    assert.deepEqual(parseReport(input), { kind: "error", error: { code: "INVALID_EVIDENCE" } });
  }
});

test("parity distinguishes missing observations from measured zero, row order, and exact backing from rounded NAV", () => {
  const original = reference();
  for (const change of [
    (r: Report) => {
      r.evidence.platformVolume24hUsdc = none();
    },
    (r: Report) => {
      r.evidence.vaults[0].volume24h = none();
    },
    (r: Report) => {
      r.evidence.vaults[0].mark.backing = some({ n: "7999999", d: "1" });
    },
    (r: Report) => {
      r.evidence.vaults[0].returns["1h"] = { status: "available", amount: "0.0" };
    },
    (r: Report) => {
      r.evidence.stocks.rows.reverse();
    },
    (r: Report) => {
      r.evidence.clanker.outside.probes++;
    },
    (r: Report) => {
      r.evidence.scope.pin.hash = "0x" + "f".repeat(64);
    },
  ]) {
    const input = reference();
    change(input);
    assert.deepEqual(compare(original, input), { kind: "error", error: { code: "PARITY_MISMATCH" } });
  }
});

test("the historical sample excludes the exact cutoff, future heights and same-height replacements", () => {
  const { pin, cutoffExclusive } = reference().evidence.clanker;
  const earlier = { ...pin, number: pin.number - 1 };
  assert.equal(inWindow({ ...earlier, timestamp: cutoffExclusive }, pin), false);
  assert.equal(inWindow({ ...earlier, timestamp: cutoffExclusive + 1 }, pin), true);
  assert.equal(inWindow(earlier, pin), true);
  assert.equal(inWindow(pin, pin), true);
  assert.equal(inWindow({ ...pin, timestamp: pin.timestamp - 1 }, pin), false);
  assert.equal(inWindow({ ...pin, number: pin.number + 1 }, pin), false);
  assert.equal(inWindow({ ...pin, hash: "0x" + "f".repeat(64) }, pin), false);
});

test("timing noise stays separate from parity and the empty-range estimate cannot supply missing account data", () => {
  const input = reference();
  input.metrics.stockLoad.warmMs = Array.from({ length: 20 }, (_, i) => 20 - i);
  assert.equal(latency(input).warmP95Ms, 19);
  assert.equal(compare(reference(), input).kind, "ok");
  const { emptyBaseHour, staging } = budgets(reference());
  assert.equal(emptyBaseHour.pin - emptyBaseHour.firstBlock + 1, 18_000);
  assert.equal(emptyBaseHour.cold.estimatedCu, 109_000);
  assert.equal(emptyBaseHour.warmGeneration.estimatedCu, 240);
  assert.deepEqual(staging.remainingAccountCu, none());
  assert.deepEqual(staging.populatedRecoveryMs, none());
});

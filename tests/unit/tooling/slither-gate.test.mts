import assert from "node:assert/strict";
import test from "node:test";
import { compareSlither } from "../../../scripts/contracts/slither-gate.mts";

const version = "0.11.6";
const entry = {
  check: "unused-return", impact: "Medium", in: "Example.read()", count: 1,
  verdict: "accepted", reason: "Only the first field is used to calculate the result.",
};
const baseline = { slither: version, findings: [entry] };
const finding = {
  check: entry.check, impact: entry.impact,
  elements: [{
    type: "function", name: "read", source_mapping: { filename_relative: "Example.sol", lines: [35] },
    type_specific_fields: { signature: "read()", parent: { name: "Example" } },
  }],
};
const report = (...detectors: unknown[]) => ({ success: true, results: { detectors } });

test("Slither accepts reviewed locations independently of their current line number", () => {
  assert.deepEqual(compareSlither(version, baseline, report(finding)),
    { kind: "ok", value: { failures: [], notices: [] } });
});

test("Slither reports a missing location without cancelling a new location or count increase", () => {
  const reference = { ...baseline, findings: [entry, { ...entry, in: "Other.read()" }] };
  const result = compareSlither(version, reference, report(finding, finding, { ...finding, check: "new-detector" }));
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") {
    assert.deepEqual(result.value.failures, [
      "Medium unused-return Example.read() at Example.sol:35 (1 -> 2)",
      "Medium new-detector Example.read() at Example.sol:35 (0 -> 1)",
    ]);
    assert.deepEqual(result.value.notices, ["Medium unused-return Other.read() (1 -> 0)"]);
  }
});

test("Slither rejects an untrusted report, duplicate review or mismatched tool version", () => {
  for (const invalid of [{ success: false }, report({ ...finding, elements: [] }), { success: true, results: {} }]) {
    assert.deepEqual(compareSlither(version, baseline, invalid), { kind: "error", error: { code: "INVALID_REPORT" } });
  }
  assert.deepEqual(compareSlither(version, { ...baseline, findings: [entry, entry] }, report()),
    { kind: "error", error: { code: "INVALID_BASELINE" } });
  assert.deepEqual(compareSlither("0.11.5", baseline, report()),
    { kind: "error", error: { code: "VERSION_MISMATCH" } });
});

"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import {
  discover,
  inventory,
  compare,
} from "../../../scripts/testing/inventory.cts";
function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test discovery "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test("test discovery rejects empty suites and duplicate source versions", (t) => {
  const dir = fixture(t);
  assert.throws(() => discover(dir), /No tests/);
  fs.writeFileSync(path.join(dir, "fixture.json"), "{}");
  fs.writeFileSync(path.join(dir, "sample.test.mjs"), "");
  assert.deepEqual(discover(dir), ["sample.test.mjs"]);
  fs.writeFileSync(path.join(dir, "sample.test.mts"), "");
  assert.throws(() => discover(dir), /Duplicate/);
});
test("renaming tests to TypeScript preserves case identity but missing and skipped cases fail parity", (t) => {
  const dir = fixture(t);
  const event = {
    file: path.join(dir, "sample.test.mjs"),
    name: "retains bigint precision",
    nesting: 0,
    skip: false,
    todo: false,
  };
  const before = inventory(dir, ["sample.test.mjs"], JSON.stringify(event));
  const after = inventory(
    dir,
    ["sample.test.mts"],
    JSON.stringify({ ...event, file: path.join(dir, "sample.test.mts") }),
  );
  compare(before, after);
  assert.throws(
    () => inventory(dir, ["sample.test.mjs"], ""),
    /no test results/,
  );
  assert.throws(
    () =>
      inventory(
        dir,
        ["sample.test.mjs", "missing.test.cjs"],
        JSON.stringify(event),
      ),
    /No cases executed/,
  );
  assert.throws(
    () =>
      inventory(
        dir,
        ["sample.test.mjs"],
        JSON.stringify({ ...event, failed: true }),
      ),
    /failure/,
  );
  assert.throws(
    () => compare(before, { ...after, cases: [] }),
    /inventory changed/,
  );
  assert.throws(
    () =>
      compare(before, { ...after, cases: [{ ...after.cases[0], skip: true }] }),
    /inventory changed/,
  );
});

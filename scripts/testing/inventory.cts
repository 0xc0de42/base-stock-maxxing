"use strict";
import fs = require("node:fs");
import path = require("node:path");
import assert = require("node:assert/strict");
const extensions = /\.(?:[cm]?js|[cm]?ts)$/;
const stem = (file: string) => file.replace(extensions, "");
function discover(
  directory: fs.PathLike,
  accept: (file: string) => boolean = () => true,
) {
  const files = fs
    .readdirSync(directory)
    .filter((file) => /\.test\.(?:[cm]?js|[cm]?ts)$/.test(file) && accept(file))
    .sort();
  assert(files.length, `No tests discovered in ${directory}`);
  assert.equal(
    new Set(files.map(stem)).size,
    files.length,
    "Duplicate JavaScript/TypeScript versions of the same test",
  );
  return files;
}
function inventory(directory: string, files: string[], output: string) {
  const events = output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line: string) => JSON.parse(line));
  assert(events.length, "Test runner produced no test results");
  assert(
    !events.some((event) => event.failed),
    "Test runner reported a failure",
  );
  const records = events
    .map(({ file, name, nesting, skip, todo }) => {
      const relative = path.relative(directory, file || "");
      assert(
        files.includes(relative),
        `Unexpected test result file: ${relative}`,
      );
      return { file: stem(relative), name, nesting, skip, todo };
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), "en"));
  for (const file of files)
    assert(
      records.some((record) => record.file === stem(file)),
      `No cases executed in ${file}`,
    );
  return { version: 1, files: files.map(stem).sort(), cases: records };
}
function compare(expected: unknown, actual: unknown) {
  assert.deepEqual(
    actual,
    expected,
    "Test inventory changed. Review missing/added/renamed/skipped cases before explicitly updating the baseline.",
  );
}
export { discover, inventory, compare };

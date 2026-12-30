import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

const project = "fusion-demo-indexed-split";
const checkpoint = ["chain", "postgres_data", "operations", "identity"];

function invoke(t: TestContext, action: string, volumes: string[], running = false) {
  const cwd = mkdtempSync(join(tmpdir(), "split-safety-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // The launcher must reject unsafe states before fetching Anvil or creating
  // any containers. Only this read-only Docker stand-in exists on PATH.
  writeFileSync(
    join(cwd, "docker"),
    `#!/bin/sh
    set -e
    test "$APP_ENV" = dev && test "$ENV" = DEV
    test -z "$PONDER_BASE_RPC_URL" && test -z "$DATABASE_URL" || exit 2
    printf '%s\\n' "$*" >> calls
    case "$*" in
      'compose -p ${project} '*' ps -q') echo "${running ? "running" : ""}" ;;
      'volume ls -q --filter label=com.docker.compose.project=${project}') echo "${volumes.map((name) => project + "_" + name).join("\n")}" ;;
      *) exit 3 ;;
    esac
  `,
    { mode: 0o700 },
  );
  const result = spawnSync(
    process.execPath,
    ["--import", resolve("scripts/register.mjs"), resolve("scripts/demo/split.cts"), action],
    {
      cwd,
      env: { HOME: cwd, PATH: cwd, ENV: "DEV", DATABASE_URL: "sentinel", PONDER_BASE_RPC_URL: "sentinel" },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr + result.stdout, /sentinel/);
  assert.doesNotMatch(readFileSync(join(cwd, "calls"), "utf8"), /\b(up|run|stop|down|info)\b/);
  return result.stderr;
}

test("split startup refuses an active project or existing state before initialization", (t) => {
  assert.match(invoke(t, "resume", checkpoint, true), /Stop the split project/);
  assert.match(invoke(t, "init", ["chain"]), /Existing split volumes/);
});

test("resume cannot create a blank database or lose journals by silently creating new volumes", (t) => {
  for (const missing of checkpoint) {
    assert.match(
      invoke(
        t,
        "resume",
        checkpoint.filter((name) => name !== missing),
      ),
      /Missing split checkpoint/,
      missing,
    );
  }
});

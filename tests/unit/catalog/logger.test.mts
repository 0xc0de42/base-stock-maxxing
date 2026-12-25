import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { FetchRequest, makeError } from "ethers";
import { createLogger, LOG_LEVELS, type LogLevel } from "../../../backend/src/config/logger.ts";

/** Everything a logger at `level` writes, by stream. */
function captured(level?: LogLevel) {
  const lines: { stream: string; text: string }[] = [];
  return { lines, logger: createLogger({ level, write: (text, stream) => lines.push({ stream, text }) }) };
}

test("the logger writes one JSON line per event, with warnings and errors on stderr", () => {
  const { lines, logger } = captured("debug");
  for (const level of LOG_LEVELS) logger[level]("catalog.test", { code: "TWO\nLINES", count: 0 });
  assert.deepEqual(lines.map((line) => line.stream), ["stdout", "stdout", "stderr", "stderr"]);
  for (const [i, { text }] of lines.entries()) {
    assert.doesNotMatch(text, /\n/);
    const { time, ...rest } = JSON.parse(text);
    assert.equal(new Date(time).toISOString(), time);
    assert.deepEqual(rest, { level: LOG_LEVELS[i], event: "catalog.test", code: "TWO\nLINES", count: 0 });
  }
});

test("the logger leaves out events below its level", () => {
  for (const [i, level] of LOG_LEVELS.entries()) {
    const { lines, logger } = captured(level);
    for (const each of LOG_LEVELS) logger[each]("catalog.test");
    assert.deepEqual(lines.map((line) => JSON.parse(line.text).level), LOG_LEVELS.slice(i));
  }
  const unset = captured();
  for (const each of LOG_LEVELS) unset.logger[each]("catalog.test");
  assert.deepEqual(unset.lines.map((line) => JSON.parse(line.text).level), ["info", "warn", "error"]);
});

test("the logger prints an error's cause and never throws on an unusual value", () => {
  const { lines, logger } = captured("info");
  const error = new TypeError("bad input");
  const circular: { self?: unknown } = {};
  circular.self = circular;
  logger.error("catalog.test", { error, circular, block: 12n, missing: undefined, none: null });
  const line = JSON.parse(lines[0].text);
  assert.deepEqual(line.error, { name: "TypeError", message: "bad input", stack: error.stack });
  assert.match(line.circular, /Circular/);
  assert.equal(line.block, "12n");
  assert.equal("missing" in line, false);
  assert.equal(line.none, null);
});

test("the logger leaves the RPC URL out of an ethers error", () => {
  const { lines, logger } = captured("info");
  const error = makeError("server response 401 Unauthorized", "SERVER_ERROR", {
    request: new FetchRequest("https://rpc.example.test/secret-key"),
    info: { requestUrl: "https://rpc.example.test/secret-key" },
  });
  assert.match(error.message, /secret-key/);
  logger.warn("catalog.test", { error });
  const line = JSON.parse(lines[0].text);
  assert.equal(line.error.message, "server response 401 Unauthorized");
  assert.match(line.error.stack, /logger\.test/);
  assert.doesNotMatch(lines[0].text, /secret-key/);
});

test("a closed log pipe does not stop the process", async () => {
  const script = `
    import { createLogger, processWriter } from "./backend/src/config/logger.ts";
    const logger = createLogger({ level: "info", write: processWriter() });
    process.stdin.once("data", () => {
      logger.info("catalog.test");
      logger.error("catalog.test");
      setTimeout(() => process.exit(7), 100);
    });
  `;
  const child = spawn(
    process.execPath,
    ["--import", "./scripts/register.mjs", "--input-type=module", "--eval", script],
    { stdio: "pipe", timeout: 20_000 },
  );
  child.stdout.destroy();
  child.stderr.destroy();
  child.stdin.write("log\n");
  assert.deepEqual(await once(child, "exit"), [7, null]);
});

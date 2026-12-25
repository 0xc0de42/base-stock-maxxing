import assert from "node:assert/strict";
import { test } from "node:test";
import { FetchRequest, makeError } from "ethers";
import { consoleWriter, createLogger, LOG_LEVELS, type LogLevel } from "../../../frontend/src/config/logger.ts";

/** Everything a logger at `level` writes. */
function captured(level?: LogLevel) {
  const lines: { text: string; level: LogLevel }[] = [];
  return { lines, logger: createLogger({ level, write: (text, own) => lines.push({ text, level: own }) }) };
}

/** What `fields` look like on the line. */
function logged(fields: Record<string, unknown>) {
  const { lines, logger } = captured();
  logger.error("page.test", fields);
  const { time: _time, level: _level, event: _event, ...rest } = JSON.parse(lines[0].text);
  return { rest, text: lines[0].text };
}

test("the frontend logger writes one JSON line per event at its own level", () => {
  const { lines, logger } = captured("debug");
  for (const level of LOG_LEVELS) logger[level]("page.test", { code: "TWO\nLINES", count: 0 });
  assert.deepEqual(lines.map((line) => line.level), LOG_LEVELS);
  for (const { text, level } of lines) {
    assert.doesNotMatch(text, /\n/);
    const { time, ...rest } = JSON.parse(text);
    assert.equal(new Date(time).toISOString(), time);
    assert.deepEqual(rest, { level, event: "page.test", code: "TWO\nLINES", count: 0 });
  }
});

test("the frontend logger leaves out events below its level, and starts at info", () => {
  for (const [i, level] of LOG_LEVELS.entries()) {
    const { lines, logger } = captured(level);
    for (const each of LOG_LEVELS) logger[each]("page.test");
    assert.deepEqual(lines.map((line) => line.level), LOG_LEVELS.slice(i));
  }
  const unset = captured();
  for (const each of LOG_LEVELS) unset.logger[each]("page.test");
  assert.deepEqual(unset.lines.map((line) => line.level), ["info", "warn", "error"]);
});

test("a log line goes to the console at the same level", (t) => {
  const written: unknown[][] = [];
  for (const level of LOG_LEVELS) t.mock.method(console, level, (...args: unknown[]) => void written.push([level, ...args]));
  for (const level of LOG_LEVELS) consoleWriter("line", level);
  assert.deepEqual(written, LOG_LEVELS.map((level) => [level, "line"]));
});

test("the frontend logger describes an error and a wallet's plain rejection", () => {
  const error = new TypeError("bad input");
  assert.deepEqual(logged({ error }).rest.error, { name: "TypeError", message: "bad input", stack: error.stack });
  assert.deepEqual(logged({ error: { code: 4001, message: "User rejected the request." } }).rest.error, {
    message: "User rejected the request.",
  });
});

test("the frontend logger never logs an address or a signature", () => {
  const signature = "0x" + "ab".repeat(65);
  const hash = "0x" + "cd".repeat(32);
  const failed = makeError("server response 401 Unauthorized", "SERVER_ERROR", {
    request: new FetchRequest("https://rpc.example.test/secret-key"),
    info: { requestUrl: "https://rpc.example.test/secret-key", signature },
  });
  assert.match(failed.message, /secret-key/);
  const plain = new Error(`no reply from wss://rpc.example.test/secret-key for ${signature} in ${hash}`);
  for (const field of [failed, plain, plain.message, { message: plain.message }, { signature }, [signature]])
    assert.doesNotMatch(logged({ field }).text, /secret-key|abab/);
  assert.equal(logged({ error: failed }).rest.error.message, "server response 401 Unauthorized");
  assert.equal(logged({ reason: plain.message }).rest.reason, `no reply from [address] for [data] in ${hash}`);
  // The place of a failure stays readable.
  assert.match(logged({ error: plain }).rest.error.stack, /logger\.test/);
});

test("logging an unusual value never throws", () => {
  const circular: { self?: unknown } = {};
  circular.self = circular;
  const hostile = {
    get message(): string {
      throw new Error("refused");
    },
  };
  assert.deepEqual(logged({ circular, hostile, block: 12n, missing: undefined, none: null, run: () => 1 }).rest, {
    circular: "[object Object]",
    hostile: "[unreadable]",
    block: "12n",
    none: null,
    run: "[object Function]",
  });
});

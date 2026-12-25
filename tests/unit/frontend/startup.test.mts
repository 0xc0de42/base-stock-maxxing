import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { onRequestError, register } from "../../../frontend/instrumentation.ts";
import { LOG_LEVELS } from "../../../frontend/src/config/logger.ts";
import { reportSettings, serverLogger } from "../../../frontend/src/config/startup.ts";
import { localEnvironment, settingsFrom, splitEnvironment } from "../../helpers/frontend-settings.mts";

/** Everything written to the console during a test, without the time. */
function consoleLines(t: TestContext) {
  const lines: Record<string, unknown>[] = [];
  for (const level of LOG_LEVELS)
    t.mock.method(console, level, (line: string) => {
      const { time: _time, ...rest } = JSON.parse(line);
      lines.push(rest);
    });
  return lines;
}

test("refused settings are reported once at start, with the code and field but not the value", (t) => {
  const lines = consoleLines(t);
  reportSettings(settingsFrom({ ...localEnvironment, CATALOG_BACKEND_URL: "private" }));
  reportSettings(settingsFrom({ ...splitEnvironment, LOG_LEVEL: "private" }));
  assert.deepEqual(lines, [
    { level: "error", event: "config.invalid", code: "INVALID_SETTING", field: "CATALOG_BACKEND_URL" },
    { level: "error", event: "config.invalid", code: "INVALID_SETTING", field: "LOG_LEVEL" },
  ]);
});

test("accepted settings are only reported at debug", (t) => {
  const lines = consoleLines(t);
  reportSettings(settingsFrom(localEnvironment));
  assert.deepEqual(lines, []);
  reportSettings(settingsFrom({ ...localEnvironment, LOG_LEVEL: "debug" }));
  reportSettings(settingsFrom({ ...splitEnvironment, LOG_LEVEL: "debug" }));
  assert.deepEqual(lines, [
    { level: "debug", event: "config.loaded", deployment: "local" },
    { level: "debug", event: "config.loaded", deployment: "dev" },
  ]);
});

test("the server logs from LOG_LEVEL up", (t) => {
  const lines = consoleLines(t);
  const logger = serverLogger(settingsFrom({ ...localEnvironment, LOG_LEVEL: "error" }));
  for (const level of LOG_LEVELS) logger[level]("request.test");
  assert.deepEqual(lines, [{ level: "error", event: "request.test" }]);
});

test("a server without settings starts and names the first missing one", async (t) => {
  const lines = consoleLines(t);
  const previous = process.env;
  t.after(() => {
    process.env = previous;
  });
  process.env = { NEXT_RUNTIME: "edge" };
  await register();
  assert.deepEqual(lines, []);
  process.env = { NEXT_RUNTIME: "nodejs" };
  await register();
  assert.deepEqual(lines, [{ level: "error", event: "config.invalid", code: "RPC_URL_MISSING", field: "RPC_URL" }]);
});

test("a failed request is logged with its route, but not its address or headers", async (t) => {
  const lines = consoleLines(t);
  const previous = process.env;
  t.after(() => {
    process.env = previous;
  });
  const error = Object.assign(new TypeError("no reply from https://rpc.example.test/secret-key"), { digest: "42" });
  // What Next.js passes.
  const received = { path: "/api/config?private=1", method: "GET", headers: { cookie: "private" } };
  const context = { routerKind: "App Router", routePath: "/api/config", routeType: "route" };
  const fail = (thrown: unknown) => onRequestError(thrown, received, context);
  process.env = { NEXT_RUNTIME: "edge" };
  await fail(error);
  assert.deepEqual(lines, []);
  process.env = { NEXT_RUNTIME: "nodejs" };
  await fail(error);
  await fail("refused");
  const request = { level: "error", event: "request.failed", route: "/api/config", type: "route", method: "GET" };
  const stack = error.stack?.replace(error.message, "no reply from [address]");
  assert.deepEqual(lines, [
    { ...request, digest: "42", error: { name: "TypeError", message: "no reply from [address]", stack } },
    { ...request, error: "refused" },
  ]);
});

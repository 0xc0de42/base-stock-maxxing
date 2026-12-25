import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { reportUncaught } from "../../../frontend/src/config/uncaught.ts";

/** A page that reports what nobody caught, and the lines it logged without their time. */
function openPage(t: TestContext) {
  const lines: Record<string, any>[] = [];
  t.mock.method(console, "error", (line: string) => {
    const { time: _time, ...rest } = JSON.parse(line);
    lines.push(rest);
  });
  const page = new EventTarget();
  reportUncaught(page as unknown as Window);
  /** Returns whether the browser would still report the error itself. */
  const happen = (type: string, fields: object) =>
    page.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), fields));
  return { lines, happen };
}

test("an unhandled rejection is logged as page.fatal, whatever it was rejected with", (t) => {
  const { lines, happen } = openPage(t);
  const reason = new TypeError("no reply from https://rpc.example.test/secret-key");
  assert.equal(happen("unhandledrejection", { reason }), true);
  happen("unhandledrejection", { reason: { code: 4001, message: "User rejected the request." } });
  happen("unhandledrejection", { reason: undefined });
  assert.deepEqual(
    lines.map(({ error, ...rest }) => ({ ...rest, message: error?.message })),
    ["no reply from [address]", "User rejected the request.", undefined].map((message) => ({
      level: "error",
      event: "page.fatal",
      source: "unhandledrejection",
      message,
    })),
  );
});

test("an uncaught error is logged as page.fatal, also when the browser hides the error", (t) => {
  const { lines, happen } = openPage(t);
  const error = new RangeError("bad input");
  assert.equal(happen("error", { error, message: "Uncaught RangeError: bad input" }), true);
  happen("error", { error: null, message: "Script error." });
  assert.deepEqual(lines, [
    {
      level: "error",
      event: "page.fatal",
      source: "error",
      error: { name: "RangeError", message: "bad input", stack: error.stack },
    },
    { level: "error", event: "page.fatal", source: "error", error: "Script error." },
  ]);
});

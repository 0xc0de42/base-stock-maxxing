import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { withinDeadline, withinTimeout } from "../../../backend/src/assets/collection.ts";

test("owned timeout settles an otherwise idle pending operation", async () => {
  const result = await withinTimeout(new Promise<string>(() => undefined), 10, "unavailable");
  assert.equal(result, "unavailable");
});

test("deadline consumes late rejection and removes its abort listener", async () => {
  const controller = new AbortController();
  const operation = Promise.withResolvers<string>();
  const pending = withinDeadline(operation.promise, controller.signal, "unavailable");
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  controller.abort();
  assert.equal(await pending, "unavailable");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  operation.reject(new Error("Adapter rejected after cancellation"));
  await Promise.resolve();
});

test("already aborted deadline still consumes the operation rejection", async () => {
  const controller = new AbortController();
  controller.abort();
  assert.equal(await withinDeadline(Promise.reject(new Error("Adapter failed")), controller.signal, "unavailable"), "unavailable");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("owned timeout preserves early values and propagates operation errors", async () => {
  assert.equal(await withinTimeout(Promise.resolve("ready"), 35_000, "unavailable"), "ready");
  const failure = new Error("Adapter failed");
  await assert.rejects(withinTimeout(Promise.reject(failure), 35_000, "unavailable"), error => error === failure);
});

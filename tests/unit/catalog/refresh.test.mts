import assert from "node:assert/strict";
import test from "node:test";
import { startCatalogRefresh, type CatalogRefreshClock } from "../../../frontend/src/fusion/catalog/refresh-scheduler.ts";

test("catalog polling pauses while hidden, bounds cadence and disposes scheduled work", () => {
  let visible = true;
  let calls = 0;
  let change = () => {};
  const timers = new Set<() => void>();
  const delays: number[] = [];
  let unsubscribed = false;
  const clock: CatalogRefreshClock = {
    visible: () => visible,
    schedule(callback, delay) { timers.add(callback); delays.push(delay); return () => { timers.delete(callback); }; },
    onVisibilityChange(callback) { change = callback; return () => { unsubscribed = true; }; },
  };
  const fire = () => { const callback = timers.values().next().value; assert(callback); timers.delete(callback); callback(); };
  const stop = startCatalogRefresh(() => calls++, clock);
  assert.deepEqual(delays, [30_000]);
  fire(); assert.equal(calls, 1); assert.equal(timers.size, 1);
  visible = false; change(); assert.equal(timers.size, 0);
  visible = true; change(); assert.equal(timers.size, 1);
  change(); assert.equal(timers.size, 1, "visibility events never multiply timers");
  fire(); assert.equal(calls, 2);
  const lateCallback = timers.values().next().value;
  stop(); assert.equal(timers.size, 0); assert.equal(unsubscribed, true);
  lateCallback?.(); assert.equal(calls, 2);
  const stopFast = startCatalogRefresh(() => calls++, clock, 0);
  assert.equal(delays.at(-1), 1_000);
  stopFast();
  visible = false;
  const stopHidden = startCatalogRefresh(() => calls++, clock);
  assert.equal(timers.size, 0);
  stopHidden();
});

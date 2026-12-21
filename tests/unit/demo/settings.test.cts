"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import { scenario, integer } from "../../../scripts/demo/settings.cts";
test("funding covers the actual ten-USDC creation and repeating one-to-five-USDC deposits", () => {
  for (const count of [2, 6, 96, 1000]) {
    const s = scenario({ DEMO_HISTORY: String(count), DEMO_LIVE_COUNT: "7" });
    assert.equal(s.creatorUsdc, (count + 7) * 10);
    const indexed = scenario({ DEMO_HISTORY: String(count), DEMO_INDEXED_PRESET: "1", DEMO_LIVE_COUNT:"0" });
    assert.equal(indexed.creatorUsdc, count * 5);
    assert.equal(indexed.live, 0);
    assert.equal(
      s.traderUsdc,
      Array.from({ length: count + 7 }, (_, i) => 1 + (i % 5)).reduce(
        (a, b) => a + b,
        0,
      ),
    );
  }
});
test("live population has an explicit funding ceiling and settings reject malformed values", () => {
  assert.equal(
    scenario({ DEMO_HISTORY:"96", DEMO_LIVE_COUNT: "continuous", DEMO_LIVE_BUDGET: "12" }).live,
    12,
  );
  for (const value of ["-1", "Infinity", "1.5", "1001", ""])
    assert.throws(() => scenario({ DEMO_HISTORY: value }));
  assert.throws(() => scenario({ DEMO_LIVE_COUNT: "forever" }));
  assert.throws(() => integer("65536", "port", 1024, 65535));
});

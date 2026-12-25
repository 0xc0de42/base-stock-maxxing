import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { none, some } from "@fusion/catalog-contracts";
import { DESIGN_DEFAULTS, type DesignConfig } from "../../../frontend/src/fusion/design/config.ts";
import { designVars } from "../../../frontend/src/fusion/design/designVars.ts";
import { DESIGN_TIMING_REV, savedDesign } from "../../../frontend/src/fusion/design/savedDesign.ts";
import { savedQuickBuySettings } from "../../../frontend/src/fusion/discover/quickBuySettings.ts";

const defaults = { amount: "10", slippage: "1" };
const V1 = "fusion.design.v1";
const V2 = "fusion.design.v2";
const design = (stored: Record<string, unknown>) =>
  savedDesign((key) => (key in stored ? some(JSON.stringify(stored[key])) : none()));

/** The warnings logged from now on, without their time and level. */
function warnings(t: TestContext) {
  const lines: Record<string, unknown>[] = [];
  t.mock.method(console, "warn", (line: string) => {
    const { time: _time, level: _level, ...rest } = JSON.parse(line);
    lines.push(rest);
  });
  return lines;
}

test("quick buy: saved settings are used as they are, and a missing one gets its default", (t) => {
  const lines = warnings(t);
  const saved = (value: unknown) => savedQuickBuySettings(some(JSON.stringify(value)));
  assert.deepEqual(savedQuickBuySettings(none()), defaults);
  assert.deepEqual(saved({ amount: "250", slippage: "0.5" }), { amount: "250", slippage: "0.5" });
  assert.deepEqual(saved({ amount: "25" }), { amount: "25", slippage: "1" });
  // The amount field can be left empty or half typed. That must not turn into an amount the visitor didn't choose.
  for (const amount of ["", ".", "1.2.3", "0"])
    assert.deepEqual(saved({ amount, slippage: "2" }), { amount, slippage: "2" });
  assert.deepEqual(lines, []);
});

test("quick buy: saved settings are damaged in one field, so only that one gets its default", (t) => {
  const lines = warnings(t);
  for (const amount of [{}, [], null, 25, true, "ten", "-5", "1e3"])
    assert.deepEqual(savedQuickBuySettings(some(JSON.stringify({ amount, slippage: "2" }))), {
      amount: "10",
      slippage: "2",
    });
  assert.equal(lines.length, 8);
  lines.length = 0;
  for (const slippage of [{}, null, 5, "", ".", "all"])
    assert.deepEqual(savedQuickBuySettings(some(JSON.stringify({ amount: "25", slippage }))), {
      amount: "25",
      slippage: "1",
    });
  assert.deepEqual(
    lines,
    Array.from({ length: 6 }, () => ({ event: "settings.invalid", key: "fusion.quickbuy", field: "slippage" })),
  );
});

test("quick buy: saved settings are damaged as a whole, so the defaults apply and the text isn't logged", (t) => {
  const lines = warnings(t);
  const damaged = ["secret words", '{"amount":"25"', "null", "7", '"25"', '["25"]'];
  for (const text of damaged) assert.deepEqual(savedQuickBuySettings(some(text)), defaults);
  assert.deepEqual(
    lines,
    damaged.map(() => ({ event: "settings.invalid", key: "fusion.quickbuy" })),
  );
});

test("design: every knob is restored as it was saved", (t) => {
  const lines = warnings(t);
  const chosen: DesignConfig = {
    base: "navy",
    accent: "pink",
    secondary: "aqua",
    secondaryText: false,
    texture: "none",
    textureStrength: 50,
    textureColors: "caution",
    textureBlur: 24,
    glow: "center",
    glowStrength: 0,
    grainOverlay: true,
    angle: 30,
    hazardBand: false,
    hazardLaunch: false,
    hazardTag: false,
    hazardColors: "secondary",
    radius: 14,
    border: 1,
    shadow: 0,
    shadowColor: "black",
    light: "br",
    headings: "plain",
    ticker: false,
    typeScale: 100,
    progressStyle: "ticks",
    indexStyle: "rail",
    navStyle: "sheet",
    rowHover: "trace",
    traceSpeed: 200,
    traceGrow: 0,
    hoverDelay: 0,
  };
  assert.deepEqual(design({ [V2]: { ...chosen, timingRev: DESIGN_TIMING_REV }, [V1]: { base: "warm" } }), chosen);
  assert.deepEqual(design({ [V2]: { ...DESIGN_DEFAULTS, timingRev: DESIGN_TIMING_REV } }), DESIGN_DEFAULTS);
  assert.deepEqual(design({}), DESIGN_DEFAULTS);
  assert.deepEqual(lines, []);
});

test("design: older saved settings take the new motion and colour defaults and keep the rest", (t) => {
  const lines = warnings(t);
  const old = { base: "navy", traceSpeed: 900, hoverDelay: 0, rowHover: "trace", indexStyle: "rail", typeScale: 130 };
  assert.deepEqual(design({ [V2]: { ...old, textureStrength: 50, timingRev: DESIGN_TIMING_REV - 1 } }), {
    ...DESIGN_DEFAULTS,
    base: "navy",
    typeScale: 130,
  });
  assert.equal(design({ [V2]: { textureStrength: 70 } }).textureStrength, 70);
  const first = { base: "navy", rowHover: "trace", shadowColor: "black", glow: "center", hazardColors: "caution" };
  assert.deepEqual(design({ [V1]: first }), { ...DESIGN_DEFAULTS, base: "navy", rowHover: "trace" });
  assert.deepEqual(lines, []);
});

test("design: saved settings are damaged, so each unreadable knob gets its default and the page has its styles", (t) => {
  const lines = warnings(t);
  const damaged = { base: "gone", accent: 3, secondary: {}, ticker: "yes", radius: "4", navStyle: null };
  const restored = design({ [V2]: { ...damaged, headings: "plain", timingRev: DESIGN_TIMING_REV } });
  assert.deepEqual(restored, { ...DESIGN_DEFAULTS, headings: "plain" });
  assert.deepEqual(designVars(restored), designVars(DESIGN_DEFAULTS));
  assert.deepEqual(lines.map(({ field }) => field).sort(), Object.keys(damaged).sort());
  assert(lines.every(({ event, key }) => event === "settings.invalid" && key === V2));
  for (const whole of [null, 7, "olive", ["olive"]]) assert.deepEqual(design({ [V1]: whole }), DESIGN_DEFAULTS);
});

import type { Option } from "@fusion/catalog-contracts";
import { restoreSettings, savedFields, type SavedFields } from "../shell/savedSettings";
import { DESIGN_DEFAULTS, type DesignConfig } from "./config";
import { DESIGN_KNOBS } from "./knobs";

export const DESIGN_STORE = "fusion.design.v2";
const DESIGN_STORE_V1 = "fusion.design.v1";

export const DESIGN_TIMING_REV = 9; // bump to push new motion defaults over saved knobs

const KNOBS = new Map(DESIGN_KNOBS.flatMap((group) => group.items).map((knob) => [knob.key, knob]));

/** Whether the knob can hold the value. A number outside the slider's limits is kept: it still gives a valid style. */
function fitsKnob<K extends keyof DesignConfig>(key: K, value: unknown): value is DesignConfig[K] {
  const knob = KNOBS.get(key);
  switch (knob?.kind) {
    case "choice":
      return knob.options.some(([id]) => id === value);
    case "toggle":
      return typeof value === "boolean";
    case "range":
      return Number.isFinite(value);
    case undefined:
      return false;
  }
}

function withCurrentMotion(saved: SavedFields): SavedFields {
  if (saved.timingRev === DESIGN_TIMING_REV) return saved;
  const { traceSpeed, hoverDelay, typeScale, rowHover, indexStyle, textureStrength } = DESIGN_DEFAULTS;
  return {
    ...saved,
    traceSpeed,
    hoverDelay,
    typeScale: saved.typeScale ?? typeScale,
    rowHover,
    indexStyle,
    // Only move knobs still at the previous default; deliberate tuning is kept.
    textureStrength:
      saved.textureStrength === 50 || saved.textureStrength == null ? textureStrength : saved.textureStrength,
  };
}

function withCurrentColours(saved: SavedFields): SavedFields {
  const { shadowColor, glow, hazardColors } = DESIGN_DEFAULTS;
  return { ...saved, shadowColor, glow, hazardColors };
}

function restore(key: string, text: Option<string>, upgrade: (saved: SavedFields) => SavedFields): DesignConfig {
  const saved = savedFields(key, text);
  return saved.kind === "some"
    ? restoreSettings(key, upgrade(saved.value), DESIGN_DEFAULTS, fitsKnob)
    : DESIGN_DEFAULTS;
}

/** The saved design, brought up to date. The first version counts only while nothing newer is saved. */
export function savedDesign(read: (key: string) => Option<string>): DesignConfig {
  const current = read(DESIGN_STORE);
  return current.kind === "some"
    ? restore(DESIGN_STORE, current, withCurrentMotion)
    : restore(DESIGN_STORE_V1, read(DESIGN_STORE_V1), withCurrentColours);
}

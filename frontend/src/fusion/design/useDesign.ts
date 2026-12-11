"use client";
import { useState } from "react";
import { readFusionStorage } from "../shell/storage";
import { DESIGN_DEFAULTS, type DesignConfig } from "./config";
import { SHOW_DESIGN_PANEL } from "./flags";

const DESIGN_STORE = "fusion.design.v2";

const DESIGN_TIMING_REV = 9; // bump to push new motion defaults over saved knobs

const DESIGN_STORE_V1 = "fusion.design.v1";

export function useDesign(): [DesignConfig, (next: DesignConfig) => void] {
  const [value, setValue] = useState<DesignConfig>(() => {
    if (!SHOW_DESIGN_PANEL) return DESIGN_DEFAULTS;
    try {
      const raw = readFusionStorage(DESIGN_STORE);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved.timingRev !== DESIGN_TIMING_REV)
          Object.assign(saved, {
            traceSpeed: DESIGN_DEFAULTS.traceSpeed,
            hoverDelay: DESIGN_DEFAULTS.hoverDelay,
            typeScale: saved.typeScale ?? DESIGN_DEFAULTS.typeScale,
            rowHover: DESIGN_DEFAULTS.rowHover,
            indexStyle: DESIGN_DEFAULTS.indexStyle,
            // Only move knobs still at the previous default; deliberate tuning is kept.
            textureStrength:
              saved.textureStrength === 50 || saved.textureStrength == null
                ? DESIGN_DEFAULTS.textureStrength
                : saved.textureStrength,
            timingRev: DESIGN_TIMING_REV,
          });
        return { ...DESIGN_DEFAULTS, ...saved };
      }
      const v1 = readFusionStorage(DESIGN_STORE_V1);
      if (v1)
        return {
          ...DESIGN_DEFAULTS,
          ...JSON.parse(v1),
          shadowColor: DESIGN_DEFAULTS.shadowColor,
          glow: DESIGN_DEFAULTS.glow,
          hazardColors: DESIGN_DEFAULTS.hazardColors,
        };
    } catch {
      // storage unavailable: fall back to defaults
    }
    return DESIGN_DEFAULTS;
  });
  const update = (next: DesignConfig) => {
    setValue(next);
    try {
      window.localStorage.setItem(
        DESIGN_STORE,
        JSON.stringify({ ...next, timingRev: DESIGN_TIMING_REV }),
      );
    } catch {
      // storage unavailable: change still applies for this session
    }
  };
  return [value, update];
}

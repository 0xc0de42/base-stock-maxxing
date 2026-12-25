"use client";
import { useState } from "react";
import { readFusionStorage } from "../shell/storage";
import { DESIGN_DEFAULTS, type DesignConfig } from "./config";
import { SHOW_DESIGN_PANEL } from "./flags";
import { DESIGN_STORE, DESIGN_TIMING_REV, savedDesign } from "./savedDesign";

export function useDesign(): [DesignConfig, (next: DesignConfig) => void] {
  const [value, setValue] = useState<DesignConfig>(() => {
    if (!SHOW_DESIGN_PANEL) return DESIGN_DEFAULTS;
    try {
      return savedDesign(readFusionStorage);
    } catch {
      // storage unavailable: fall back to defaults
    }
    return DESIGN_DEFAULTS;
  });
  const update = (next: DesignConfig) => {
    setValue(next);
    try {
      window.localStorage.setItem(DESIGN_STORE, JSON.stringify({ ...next, timingRev: DESIGN_TIMING_REV }));
    } catch {
      // storage unavailable: change still applies for this session
    }
  };
  return [value, update];
}

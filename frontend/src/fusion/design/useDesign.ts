"use client";
import { useState } from "react";
import { readSaved, saveJson } from "../shell/storage";
import { DESIGN_DEFAULTS, type DesignConfig } from "./config";
import { SHOW_DESIGN_PANEL } from "./flags";
import { DESIGN_STORE, DESIGN_TIMING_REV, savedDesign } from "./savedDesign";

export function useDesign(): [DesignConfig, (next: DesignConfig) => void] {
  const [value, setValue] = useState<DesignConfig>(() =>
    SHOW_DESIGN_PANEL ? savedDesign(readSaved) : DESIGN_DEFAULTS,
  );
  const update = (next: DesignConfig) => {
    setValue(next);
    saveJson(DESIGN_STORE, { ...next, timingRev: DESIGN_TIMING_REV });
  };
  return [value, update];
}

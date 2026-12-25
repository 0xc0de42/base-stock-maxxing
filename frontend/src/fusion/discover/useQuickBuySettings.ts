"use client";
import { useState } from "react";
import { readFusionStorage } from "../shell/storage";
import { QUICK_BUY_DEFAULTS, QUICK_BUY_KEY, type QuickBuySettings, savedQuickBuySettings } from "./quickBuySettings";

export function useQuickBuySettings(): [QuickBuySettings, (next: QuickBuySettings) => void] {
  const [value, setValue] = useState(() => {
    try {
      return savedQuickBuySettings(readFusionStorage(QUICK_BUY_KEY));
    } catch {
      return QUICK_BUY_DEFAULTS;
    }
  });
  const update = (next: QuickBuySettings) => {
    setValue(next);
    try {
      window.localStorage.setItem(QUICK_BUY_KEY, JSON.stringify(next));
    } catch {
      /* session only */
    }
  };
  return [value, update];
}

"use client";
import { useState } from "react";
import { readSaved, saveJson } from "../shell/storage";
import { QUICK_BUY_KEY, type QuickBuySettings, savedQuickBuySettings } from "./quickBuySettings";

export function useQuickBuySettings(): [QuickBuySettings, (next: QuickBuySettings) => void] {
  const [value, setValue] = useState(() => savedQuickBuySettings(readSaved(QUICK_BUY_KEY)));
  const update = (next: QuickBuySettings) => {
    setValue(next);
    saveJson(QUICK_BUY_KEY, next);
  };
  return [value, update];
}

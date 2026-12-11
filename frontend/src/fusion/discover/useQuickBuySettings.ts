"use client";
import { useState } from "react";
import { readFusionStorage } from "../shell/storage";

const QB_KEY = "fusion.quickbuy";

export function useQuickBuySettings(): [
  { amount: string; slippage: string },
  (next: { amount: string; slippage: string }) => void,
] {
  const [value, setValue] = useState(() => {
    try {
      return {
        amount: "10",
        slippage: "1",
        ...JSON.parse(readFusionStorage(QB_KEY) ?? "{}"),
      };
    } catch {
      return { amount: "10", slippage: "1" };
    }
  });
  const update = (next: { amount: string; slippage: string }) => {
    setValue(next);
    try {
      window.localStorage.setItem(QB_KEY, JSON.stringify(next));
    } catch {
      /* session only */
    }
  };
  return [value, update];
}

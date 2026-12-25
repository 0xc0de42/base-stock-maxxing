import type { Option } from "@fusion/catalog-contracts";
import { restoreSettings, savedFields } from "../shell/savedSettings";

export type QuickBuySettings = { amount: string; slippage: string };

export const QUICK_BUY_KEY = "fusion.quickbuy";
export const QUICK_BUY_DEFAULTS: QuickBuySettings = { amount: "10", slippage: "1" };

/** What the menu can save. Its amount field keeps digits and dots, and may be empty. A buy checks both values again. */
const READABLE: Record<keyof QuickBuySettings, RegExp> = { amount: /^[\d.]*$/, slippage: /^\d+(\.\d+)?$/ };

const isReadable = <K extends keyof QuickBuySettings>(field: K, value: unknown): value is QuickBuySettings[K] =>
  typeof value === "string" && READABLE[field].test(value);

export function savedQuickBuySettings(text: Option<string>): QuickBuySettings {
  const saved = savedFields(QUICK_BUY_KEY, text);
  return saved.kind === "some"
    ? restoreSettings(QUICK_BUY_KEY, saved.value, QUICK_BUY_DEFAULTS, isReadable)
    : QUICK_BUY_DEFAULTS;
}

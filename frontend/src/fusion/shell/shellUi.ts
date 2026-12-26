"use client";
import { FILL_GREEN, FILL_RED, SOLID_GREEN, SOLID_RED } from "../ui/tokens";
import type { Ui } from "./context";
import { createFormat } from "./format";

/** Fusion's community channels for the side menu. A channel without an account yet has no button. */
export function shellUi(zh: boolean, t: Ui["t"]): Ui {
  // Chinese convention: red is up. Elsewhere green is up.
  const redUp = zh;
  return {
    t,
    zh,
    f: createFormat(zh, t),
    upText: redUp ? "text-[#F6465D]" : "text-[#2EBD85]",
    downText: redUp ? "text-[#2EBD85]" : "text-[#F6465D]",
    buyClass: redUp ? SOLID_RED : SOLID_GREEN,
    sellClass: redUp ? SOLID_GREEN : SOLID_RED,
    buyFill: redUp ? FILL_RED : FILL_GREEN,
    sellFill: redUp ? FILL_GREEN : FILL_RED,
  };
}

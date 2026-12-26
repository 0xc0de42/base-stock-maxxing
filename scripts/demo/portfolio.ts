import { demoPortfolio as buildPortfolio, type DemoPortfolio } from "../../frontend/src/fusion/live/demoPopulation";

// The CLI cannot continue a batch with a missing slot. Its top-level handler reports the refusal.
export function demoPortfolio(index: number, historySize: number): DemoPortfolio {
  const slot = buildPortfolio(index, historySize);
  if (slot.kind === "error") throw new Error(slot.error.message, { cause: slot.error });
  return slot.value;
}

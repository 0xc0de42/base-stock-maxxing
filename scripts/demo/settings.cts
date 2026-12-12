"use strict";
export type DemoEnvironment = Readonly<Record<string, string | undefined>>;
export interface DemoScenario {
  history: number;
  live: number;
  continuous: boolean;
  creatorUsdc: number;
  traderUsdc: number;
}
export function integer(
  value: unknown,
  name: string,
  min: number,
  max: number,
): number {
  if (
    !/^\d+$/.test(String(value)) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < min ||
    Number(value) > max
  )
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return Number(value);
}
export function scenario(env: DemoEnvironment = process.env): DemoScenario {
  const history = integer(env.DEMO_HISTORY ?? "96", "DEMO_HISTORY", 2, 1000);
  const continuous = env.DEMO_LIVE_COUNT === "continuous";
  const live = integer(
    continuous ? (env.DEMO_LIVE_BUDGET ?? "100") : (env.DEMO_LIVE_COUNT ?? "0"),
    continuous ? "DEMO_LIVE_BUDGET" : "DEMO_LIVE_COUNT",
    0,
    1000000,
  );
  const slots = history + live;
  const traderUsdc =
    Math.floor(slots / 5) * 15 + ((slots % 5) * ((slots % 5) + 1)) / 2;
  const firstPurchase = env.DEMO_INDEXED_PRESET === "1" ? 5 : 10;
  return { history, live, continuous, creatorUsdc: slots * firstPurchase, traderUsdc };
}

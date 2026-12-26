import { readFileSync } from "node:fs";
import type { PresetFork } from "./preset-fork.mts";

export const cap = 5_000_000n;
export const rate = 2_000_000n;
export const weights = {
  parent: [4000n, 6000n],
  control: [4000n, 6000n],
} as const;

export function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

export type BrowserFork = PresetFork;
export type Asset = PresetFork["identity"]["assets"][number];

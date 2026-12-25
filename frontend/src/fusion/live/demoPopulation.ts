import { defaultForm, type CreateForm } from "../core";
import { originalV5FixedFields, type LaunchFunding } from "./originalLaunch";
import type { Address } from "./types";

// Direct USDC pools and token identities at the repository's pinned Base block.
// See docs/MILESTONE-4-BASKET.md. The launch planner verifies each route again.
const universe = [
  { symbol: "TEST", token: "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC" },
  { symbol: "MIGRANT AID", token: "0x4b6b5e2E19491C1C19c90EdFBb4A2fE397EEcccc" },
  { symbol: "SKINNY", token: "0x88D029c6F6158d47E40b52c8aB1B32548F0FCcCC" },
  { symbol: "ReBoot", token: "0xb39f8E33eF5856e114af9c73d7E30c30045BcCcC" },
  { symbol: "Tt", token: "0xdcF8B29Eb7A835945f41d4F8d24351d4aa5bCCcC" },
] as const satisfies readonly { symbol: string; token: Address }[];

const profiles = [
  { name: "Core Pair", weights: [50, 50] },
  { name: "Conviction", weights: [75, 25] },
  { name: "Balanced Trio", weights: [34, 33, 33] },
  { name: "Broad Market", weights: [30, 25, 20, 15, 10] },
  { name: "Focus Four", weights: [55, 25, 15, 5] },
  { name: "Equal Basket", weights: [20, 20, 20, 20, 20] },
] as const;

export const defaultHistorySize = 96;
const span = 3 * 365 * 86400;

export type DemoPhase = { kind: "history"; offsetSeconds: number } | { kind: "live" };
export interface DemoPortfolio {
  phase: DemoPhase;
  form: CreateForm;
  funding: LaunchFunding;
  buyUsdcRaw: bigint;
}

/** Pure and deterministic. The caller owns RPC, wallet, time and persistence. */
export function demoPortfolio(index: number, historySize: number, metadataURI: string): DemoPortfolio {
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= 36 ** 7 ||
    !Number.isSafeInteger(historySize) ||
    historySize < 2 ||
    historySize > 1000
  )
    throw new Error("Expected a nonnegative slot and 2–1000 historical launches.");
  const profile = profiles[index % profiles.length];
  const series = Math.floor(index / profiles.length);
  // Walk a permutation of the five constituents. Rotate weights and membership across series.
  const step = 1 + (Math.floor(series / universe.length) % (universe.length - 1));
  const first = (series + (index % profiles.length)) % universe.length;
  const picks = profile.weights.map((weight, i) => ({
    asset: universe[(first + i * step) % universe.length].token,
    weight: String(weight),
  }));
  const serial = (index + 1).toString(36).toUpperCase();
  const symbol = "D" + serial.padStart(4, "0");
  const form: CreateForm = {
    ...defaultForm(null),
    ...originalV5FixedFields,
    name: profile.name + " " + (series + 1),
    symbol,
    picks,
    seed: "999999999",
    nav: "0.0000000001",
    buyTax: "2",
    sellTax: "2",
    dividends: "0",
    acc: "0",
    ret: "0",
    minStrategy: "0",
    minHold: "0",
    slippage: "3",
  };
  const funding: LaunchFunding = {
    mode: "withQuote",
    reserveBudget: "10",
    minimumCreatorShares: "1",
    antiSnipeEnabled: false,
    metadataURI: metadataURI.replaceAll("{symbol}", symbol),
  };
  // Concentrate the final quarter in the last twelve hours of simulated history.
  const recent = Math.max(1, Math.floor(historySize / 4));
  const older = historySize - recent;
  const offsetSeconds =
    index < older
      ? Math.floor((index * (span - 43200)) / older)
      : span - Math.floor(((historySize - 1 - index) * 43200) / recent);
  return {
    phase: index < historySize ? { kind: "history", offsetSeconds } : { kind: "live" },
    form,
    funding,
    buyUsdcRaw: BigInt(1 + (index % 5)) * 1_000_000n,
  };
}

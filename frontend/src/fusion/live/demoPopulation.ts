import { err, ok, type Result } from "@fusion/catalog-contracts";
import { defaultForm, type CreateForm } from "../core";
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

type DemoPhase = { kind: "history"; offsetSeconds: number } | { kind: "live" };
export interface DemoPortfolio {
  phase: DemoPhase;
  form: CreateForm;
  buyUsdcRaw: bigint;
}

/** Pure and deterministic. The caller owns RPC, wallet, time and persistence. */
export function demoPortfolio(
  index: number,
  historySize: number,
): Result<DemoPortfolio, { code: "INVALID_SLOT"; message: string }> {
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= 36 ** 7 ||
    !Number.isSafeInteger(historySize) ||
    historySize < 2 ||
    historySize > 1000
  )
    return err({ code: "INVALID_SLOT", message: "Expected a nonnegative slot and 2–1000 historical launches." });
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
    taxDays: "0",
    antiFarmerMinutes: "0",
    lp: "0",
    poolUsd: "0",
    poolShares: "0",
    dividendToken: "usd",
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
  // Concentrate the final quarter in the last twelve hours of simulated history.
  const recent = Math.max(1, Math.floor(historySize / 4));
  const older = historySize - recent;
  const offsetSeconds =
    index < older
      ? Math.floor((index * (span - 43200)) / older)
      : span - Math.floor(((historySize - 1 - index) * 43200) / recent);
  return ok({
    phase: index < historySize ? { kind: "history", offsetSeconds } : { kind: "live" },
    form,
    buyUsdcRaw: BigInt(1 + (index % 5)) * 1_000_000n,
  });
}

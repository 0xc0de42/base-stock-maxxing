import { none } from "@fusion/catalog-contracts";
import { latency, type Report } from "./evidence.mts";

// Recorded empty-range Ponder 0.18.10 experiment, independent of the fixture provider counters.
// No launch density, state calls, retries, other account traffic or upstream fork misses included.
function emptyScan(logs: number, blocks: number) {
  return { logs, blocks, estimatedCu: 60 * logs + 20 * blocks };
}

export function budgets(reference: Report) {
  const { coldMs, warmP95Ms } = latency(reference);
  return {
    parityDifferencesAllowed: 0,
    offlineObservation: { coldMs, warmP95Ms },
    maxPairedApiP95Ratio: 1,
    apiBlockchainCallsAllowed: 0,
    historicalForkStateReadsAllowed: 0,
    repeatedValidPathDiscoveriesAllowed: 0,
    account: { cuPer30DaysExclusive: 24_000_000, sustainedCuPerSecondExclusive: 240, maxLogBlocks: 10 },
    emptyBaseHour: {
      firstBlock: 73_259_762,
      pin: 73_277_761,
      cold: emptyScan(1_806, 32),
      restart: emptyScan(0, 12),
      warmGeneration: emptyScan(0, 12),
    },
    // Offline runs can never substitute for these independent measurements.
    staging: {
      remainingAccountCu: none<number>(),
      measuredAccountCu: none<number>(),
      apiP95Ms: none<number>(),
      readinessMs: none<number>(),
      lagBlocks: none<number>(),
      populatedRecoveryMs: none<number>(),
      prunedRebuildMs: none<number>(),
    },
  };
}

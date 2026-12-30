import { none, some, type CatalogRow } from "@fusion/catalog-contracts";

/** A measured row for normalization and watch tests. It never enters a launch directory. */
export function launchRow(address: string, fetchedAtMs: number, volume: number | null = 0, start?: number): CatalogRow {
  const absent = { status: "unavailable", reason: "not-reported" } as const;
  const context = { source: "clanker", fetchedAtMs, measuredAtMs: none(), block: none() } as const;
  const interval = {
    startMs: start ?? Math.max(0, fetchedAtMs - 86_400_000),
    endMs: fetchedAtMs,
    coverage: start === undefined ? "unknown" : "partial",
  } as const;
  return {
    identity: { chainId: 8453, address },
    execution: { kind: "source-chain" },
    name: "Token",
    symbol: "T",
    creator: none(),
    provenance: ["clanker"],
    logoUrl: none(),
    launchedAtMs: start === undefined ? none() : some(start),
    reportedChanges:
      volume === null
        ? []
        : [
            {
              status: "available",
              context,
              value: { windowHours: 24, amount: 5, unit: "percentage-points", coverage: interval.coverage },
            },
          ],
    supply: absent,
    supplyValueUsd: absent,
    price: volume === null ? absent : { status: "available", context, value: { amount: 1, unit: "USD" } },
    volume:
      volume === null ? absent : { status: "available", context, value: { amount: volume, unit: "USD", interval } },
    change:
      volume === null
        ? absent
        : { status: "available", context, value: { amount: 5, unit: "percentage-points", interval } },
  };
}

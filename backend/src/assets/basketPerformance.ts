import { formatUnits } from "ethers/utils";
import { z } from "zod";
import {
  addressSchema,
  basketHistorySchema,
  basketSnapshotSchema,
  decimalSchema,
  hashSchema,
  timestampSchema,
  err,
  ok,
  type Result,
  none,
  optionSchema,
  some,
  type AssetRow,
  type AssetObservationContext,
  type BasketHistory,
  type Option,
} from "@fusion/catalog-contracts";
import type { BlockRef } from "../../../packages/fusion-read/src/types";
import type { FusionCollection } from "./fusion";
import type { Ledger } from "./basketTrades";
import { missing } from "./normalize";
import { scale, usdc, type Fraction } from "./spotBacking";

export const markSchema = z.object({
  address: addressSchema,
  factory: addressSchema,
  basket: basketSnapshotSchema,
  method: z.literal("stored-route-spot-backing"),
  backing: optionSchema(z.object({ n: z.string().regex(/^\d+$/), d: z.string().regex(/^[1-9]\d*$/) })),
});
export type Mark = z.infer<typeof markSchema>;
export interface TimedMark {
  mark: Mark;
  atMs: number;
}

const method = "stored-route-spot-backing";
export interface PerformanceSample {
  mark: { backing: Mark["backing"]; basket: Pick<Mark["basket"], "block" | "supply"> };
  atMs: number;
}
/** What basket history needs from a stored mark. A `TimedMark` also satisfies it. */
export interface TimedSample extends PerformanceSample {
  mark: PerformanceSample["mark"] & Pick<Mark, "address" | "factory">;
}
function nav(mark: PerformanceSample["mark"]): Fraction | undefined {
  const { supply } = mark.basket;
  if (mark.backing.kind === "none" || supply.kind === "none" || !BigInt(supply.value)) return;
  const { n, d } = mark.backing.value;
  return scale({ n: BigInt(n), d: BigInt(d) }, 10n ** 18n, BigInt(supply.value));
}
function percent(start: Fraction, end: Fraction) {
  const a = start.n * end.d,
    b = end.n * start.d;
  return formatUnits(((b - a) * 100n * 10n ** 18n) / a, 18);
}
const deltaSchema = z.union([
  z.enum(["insufficient-history", "incomplete-valuation", "zero-starting-value"]),
  z.strictObject({ startMs: timestampSchema, startHash: hashSchema, amount: decimalSchema }),
]);

// Store only facts derived from canonical marks. Availability, timestamps and
// provenance of the live primary valuation are bound afresh on each request.
export const performanceSummarySchema = z.strictObject({
  hasCompleteHead: z.boolean(),
  points: basketHistorySchema.shape.points,
  sinceLaunch: deltaSchema,
  windows: z.strictObject({ 1: deltaSchema, 4: deltaSchema, 12: deltaSchema, 24: deltaSchema, 168: deltaSchema }),
});
export type PerformanceSummary = z.infer<typeof performanceSummarySchema>;
type Launch = { block: number; supply: bigint; isolated: boolean };

/** The offline recovery audit, summary worker and API share the same baseline and chart rules. */
export function summarizePerformance(
  samples: readonly PerformanceSample[],
  launch: Launch,
  head: BlockRef,
): PerformanceSummary {
  const series: PerformanceSample[] = [];
  for (const sample of samples) {
    // Fork restores can advance the height while moving the clock backwards.
    while (series.length && series[series.length - 1].atMs >= sample.atMs) series.pop();
    series.push(sample);
  }
  const supply = series[0]?.mark.basket.supply;
  const isolated =
    launch.isolated &&
    series[0]?.mark.basket.block.number === String(launch.block) &&
    supply.kind === "some" &&
    BigInt(supply.value) === launch.supply;
  const endMs = head.timestamp * 1000;
  const last = series.at(-1);
  const atHead = last?.atMs === endMs && last.mark.basket.block.hash === head.hash;
  const end = atHead ? nav(last.mark) : undefined;
  const points: BasketHistory["points"] = [];
  for (const { mark, atMs } of series) {
    const value = nav(mark);
    if (value) points.push({ block: mark.basket.block, atMs, navPerShareUsdc: usdc(value) });
  }
  function change(start?: PerformanceSample): PerformanceSummary["sinceLaunch"] {
    if (!start || start.atMs >= endMs) return "insufficient-history";
    const base = nav(start.mark);
    if (!base || !end) return "incomplete-valuation";
    if (!base.n) return "zero-starting-value";
    return { startMs: start.atMs, startHash: start.mark.basket.block.hash, amount: percent(base, end) };
  }
  function fixed(hours: number) {
    const at = endMs - hours * 3600000;
    return change(series.findLast((s) => s.atMs <= at && at - s.atMs <= 300000));
  }
  return {
    hasCompleteHead: atHead && last.mark.backing.kind === "some",
    points,
    sinceLaunch: change(isolated ? series[0] : undefined),
    windows: { 1: fixed(1), 4: fixed(4), 12: fixed(12), 24: fixed(24), 168: fixed(168) },
  };
}

export function basketPerformance(
  samples: readonly PerformanceSample[],
  launch: Launch,
  head: BlockRef,
  primary: Option<AssetObservationContext>,
) {
  return presentPerformance(summarizePerformance(samples, launch, head), head, primary);
}

function presentPerformance(summary: PerformanceSummary, head: BlockRef, primary: Option<AssetObservationContext>) {
  const endMs = head.timestamp * 1000;
  function change(delta: PerformanceSummary["sinceLaunch"]): BasketHistory["sinceLaunch"] {
    if (delta === "insufficient-history") return missing(delta);
    if (primary.kind === "none") return missing("incomplete-valuation");
    if (typeof delta === "string") return { status: "unavailable", reason: delta };
    return {
      status: "available",
      context: {
        ...primary.value,
        derivation: { kind: "derived", method, inputs: [delta.startHash, head.hash] },
      },
      value: {
        amount: delta.amount,
        unit: "percentage-points",
        currency: "USDC",
        basis: "nav-per-share",
        valuationMethod: method,
        interval: { startMs: delta.startMs, endMs, coverage: "complete" },
      },
    };
  }
  function fixed(windowHours: 1 | 4 | 12 | 24 | 168): AssetRow["returns"]["1h"] {
    const delta = change(summary.windows[windowHours]);
    if (delta.status !== "available") return delta.status === "unavailable" ? delta : missing("insufficient-history");
    return {
      ...delta,
      value: { ...delta.value, windowHours, coverage: "complete", interval: some(delta.value.interval) },
    };
  }
  return {
    points: summary.points,
    sinceLaunch: change(summary.sinceLaunch),
    return7d: fixed(168),
    returns: { "1h": fixed(1), "4h": fixed(4), "12h": fixed(12), "24h": fixed(24) },
  };
}

export function sampleMarks(collection: FusionCollection): Mark[] {
  const head = collection.checkpoint;
  if (!head) return [];
  const marks: Mark[] = [];
  for (const row of collection.rows) {
    const e = row.extension,
      address = row.identity.address.toLowerCase();
    if (e.kind !== "fusion" || !e.factory || !e.basket || e.basket.block.hash !== head.hash) continue;
    const value = collection.valuations?.get(address);
    marks.push({
      address,
      factory: e.factory.toLowerCase(),
      basket: e.basket,
      method,
      backing:
        value && e.backing.status === "available" && e.backing.value.coverage === "complete"
          ? some({ n: String(value.n), d: String(value.d) })
          : none(),
    });
  }
  return marks;
}

/** Marks are in canonical height order, which need not be time order. */
export function applyBasketHistory(
  collection: FusionCollection,
  ledger: Ledger | { launches: Ledger["launches"]; platform?: never; baskets?: never },
  samples: readonly TimedSample[],
  summaries: ReadonlyMap<string, PerformanceSummary> = new Map(),
): Result<FusionCollection, { code: "COVERAGE_GAP" }> {
  const head = collection.checkpoint;
  if (!head) return err({ code: "COVERAGE_GAP" });
  const endMs = head.timestamp * 1000;
  const { launches, platform, baskets } = ledger;
  // A registered row without its creation log proves this scan is incomplete.
  if (
    collection.rows.some(
      (row) =>
        row.extension.kind !== "fusion" ||
        !row.extension.factory ||
        launches.get(row.identity.address.toLowerCase())?.factory !== row.extension.factory.toLowerCase(),
    )
  )
    return err({ code: "COVERAGE_GAP" });
  const history = new Map<string, TimedSample[]>();
  for (const { mark, atMs } of samples) {
    const launch = launches.get(mark.address);
    if (!launch || launch.factory !== mark.factory || BigInt(mark.basket.block.number) < BigInt(launch.block)) continue;
    const series = history.get(mark.address) ?? [];
    series.push({ mark, atMs });
    history.set(mark.address, series);
  }
  const rows = collection.rows.map((row): AssetRow => {
    const id = row.identity.address.toLowerCase(),
      e = row.extension;
    const launch = launches.get(id),
      volume = baskets?.get(id),
      series = history.get(id) ?? [];
    if (e.kind !== "fusion" || !launch || launch.factory !== e.factory?.toLowerCase()) return row;
    const primary = row.valuation.primary;
    const { returns, ...metrics } = presentPerformance(
      summaries.get(id) ?? summarizePerformance(series, launch, head),
      head,
      primary.status === "available" ? some(primary.context) : none(),
    );
    if (!volume)
      return {
        ...row,
        returns,
        volume24h: missing("upstream-failure"),
        extension: { ...e, history: { ...metrics, volume24h: none() } },
      };
    const money = (v: bigint) => formatUnits(v, 6);
    return {
      ...row,
      returns,
      extension: {
        ...e,
        history: {
          ...metrics,
          volume24h: some({
            directUsdc: money(volume.direct),
            nestedUsdc: money(volume.nested),
            internalUsdc: money(volume.internal),
          }),
        },
      },
      volume24h: {
        status: "available",
        value: {
          amount: money(volume.direct + volume.nested),
          currency: "USDC",
          venues: ["Fusion"],
          interval: { startMs: endMs - 86400000, endMs, coverage: "complete" },
        },
        context: {
          source: "fusion",
          fetchedAtMs: collection.fetchedAtMs,
          measuredAtMs: some(endMs),
          block: some({ number: String(head.number), hash: head.hash }),
          derivation: {
            kind: "derived",
            method: "vault-settlements",
            inputs: ["Deposited.spentQuote", "Redeemed.receivedQuote"],
          },
        },
      },
    };
  });
  return ok({
    ...collection,
    rows,
    ...(platform !== undefined && { platformVolume24hUsdc: formatUnits(platform, 6) }),
  });
}

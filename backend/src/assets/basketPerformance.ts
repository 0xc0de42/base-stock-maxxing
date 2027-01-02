import { formatUnits } from "ethers/utils";
import { z } from "zod";
import {
  addressSchema,
  basketSnapshotSchema,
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
/** The offline recovery audit and the API use identical baseline and chart rules. */
export function basketPerformance(
  samples: readonly PerformanceSample[],
  launch: { block: number; supply: bigint; isolated: boolean },
  head: BlockRef,
  primary: Option<AssetObservationContext>,
) {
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
  const end =
    last?.atMs === endMs && last.mark.basket.block.hash === head.hash && primary.kind === "some"
      ? nav(last.mark)
      : undefined;
  const points: BasketHistory["points"] = [];
  for (const { mark, atMs } of series) {
    const value = nav(mark);
    if (value) points.push({ block: mark.basket.block, atMs, navPerShareUsdc: usdc(value) });
  }
  function change(start?: PerformanceSample): BasketHistory["sinceLaunch"] {
    if (!start || start.atMs >= endMs) return missing("insufficient-history");
    const base = nav(start.mark);
    if (!base || !end || !last || primary.kind === "none") return missing("incomplete-valuation");
    if (!base.n) return { status: "unavailable", reason: "zero-starting-value" };
    return {
      status: "available",
      context: {
        ...primary.value,
        derivation: { kind: "derived", method, inputs: [start.mark.basket.block.hash, last.mark.basket.block.hash] },
      },
      value: {
        amount: percent(base, end),
        unit: "percentage-points",
        currency: "USDC",
        basis: "nav-per-share",
        valuationMethod: method,
        interval: { startMs: start.atMs, endMs, coverage: "complete" },
      },
    };
  }
  function fixed(windowHours: 1 | 4 | 12 | 24 | 168): AssetRow["returns"]["1h"] {
    const at = endMs - windowHours * 3600000;
    const delta = change(series.findLast((s) => s.atMs <= at && at - s.atMs <= 300000));
    if (delta.status !== "available") return delta.status === "unavailable" ? delta : missing("insufficient-history");
    return {
      ...delta,
      value: { ...delta.value, windowHours, coverage: "complete", interval: some(delta.value.interval) },
    };
  }
  return {
    points,
    sinceLaunch: change(isolated ? series[0] : undefined),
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
    const { returns, ...metrics } = basketPerformance(
      series,
      launch,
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

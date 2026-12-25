import {
  assertNever,
  type CatalogRow,
  type ObservationContext,
  type ObservationInterval,
} from "@fusion/catalog-contracts";
import { SOURCE_NAMES } from "../catalog/types";

type MetricObservation =
  CatalogRow["price"] | CatalogRow["volume"] | CatalogRow["change"] | CatalogRow["supplyValueUsd"];
type AbsentObservation = Extract<MetricObservation, { status: "unavailable" | "inapplicable" }>;
type ReportedChange = Extract<CatalogRow["reportedChanges"][number], { status: "available" | "stale" }>;
export type ReportedWindow = ReportedChange["value"]["windowHours"];

/** A reported value with its provenance, or an explicit unavailable reason. Never a default zero.
 * `notes` are short qualifiers that must stay visible next to the value, not only in its title. */
export type MetricCell =
  | { kind: "value"; amount: number; stale: boolean; qualified: boolean; notes: readonly string[]; title: string }
  | { kind: "unavailable"; title: string };

const DAY_MS = 86_400_000;
const UNAVAILABLE_REASON: Record<Extract<MetricObservation, { status: "unavailable" }>["reason"], string> = {
  "not-reported": "Unavailable: not reported by the source",
  "provider-failed": "Unavailable: the source request failed",
  "invalid-data": "Unavailable: the source returned invalid data",
};

const time = (ms: number) => new Date(ms).toLocaleTimeString();
const hours = (interval: ObservationInterval) => `${Math.round((interval.endMs - interval.startMs) / 3_600_000)}h`;

/** Source and timing sentences that follow each metric's value basis. */
function contextTitle(context: ObservationContext, staleSinceMs?: number): string {
  const source = SOURCE_NAMES[context.source];
  const reported =
    context.measuredAtMs.kind === "some"
      ? `Reported by ${source} at ${time(context.measuredAtMs.value)}.`
      : `Reported by ${source}. Measurement time unknown.`;
  const stale = staleSinceMs === undefined ? [] : [`Stale since ${time(staleSinceMs)}.`];
  return [reported, `Fetched at ${time(context.fetchedAtMs)}.`, ...stale].join(" ");
}

const windowBasis = (label: string, interval: ObservationInterval) =>
  `${label} over ${hours(interval)} with ${interval.coverage} coverage.`;

function absentCell(observation: AbsentObservation): MetricCell {
  switch (observation.status) {
    case "unavailable":
      return { kind: "unavailable", title: UNAVAILABLE_REASON[observation.reason] };
    case "inapplicable":
      return { kind: "unavailable", title: "Not applicable to this asset" };
    default:
      return assertNever(observation);
  }
}

/** Volume over its reported window. A window that is not a complete 24 hours is shown, but marked as qualified. */
export function windowedCell(observation: CatalogRow["volume"]): MetricCell {
  switch (observation.status) {
    case "available":
    case "stale": {
      const { interval } = observation.value;
      const staleSinceMs = observation.status === "stale" ? observation.staleSinceMs : undefined;
      return {
        kind: "value",
        amount: observation.value.amount,
        stale: staleSinceMs !== undefined,
        qualified: interval.coverage !== "complete" || interval.endMs - interval.startMs !== DAY_MS,
        notes: [],
        title: `${windowBasis("USD volume", interval)} ${contextTitle(observation.context, staleSinceMs)}`,
      };
    }
    case "unavailable":
    case "inapplicable":
      return absentCell(observation);
    default:
      return assertNever(observation);
  }
}

/** The fixed 24h return, for both its cell and its sort order. Only an available change with complete
 * coverage over exactly 24 hours qualifies; partial, unknown, shorter, longer or stale returns are
 * unavailable, with their observation context kept in the title. A reported zero stays zero. */
export function fixedDayChangeCell(observation: CatalogRow["change"]): MetricCell {
  switch (observation.status) {
    case "available":
    case "stale": {
      const { interval } = observation.value;
      const staleSinceMs = observation.status === "stale" ? observation.staleSinceMs : undefined;
      const detail = `${windowBasis("Price change", interval)} ${contextTitle(observation.context, staleSinceMs)}`;
      if (staleSinceMs !== undefined)
        return { kind: "unavailable", title: `Unavailable: the 24h return is stale. ${detail}` };
      if (interval.coverage !== "complete" || interval.endMs - interval.startMs !== DAY_MS)
        return { kind: "unavailable", title: `Unavailable: not a complete 24h return. ${detail}` };
      return {
        kind: "value",
        amount: observation.value.amount,
        stale: false,
        qualified: false,
        notes: [],
        title: detail,
      };
    }
    case "unavailable":
    case "inapplicable":
      return absentCell(observation);
    default:
      return assertNever(observation);
  }
}

function reportedCoverage(
  change: ReportedChange,
  launchedAtMs: CatalogRow["launchedAtMs"],
): { note: readonly string[]; title: string } {
  switch (change.value.coverage) {
    case "partial":
      return {
        note: ["since launch"],
        title:
          launchedAtMs.kind === "some"
            ? `Partial history since launch at ${new Date(launchedAtMs.value).toLocaleString()}.`
            : "Partial history since launch. Launch time unknown.",
      };
    case "unknown":
      return { note: [], title: "Coverage of the labelled period is unverified." };
    default:
      return assertNever(change.value.coverage);
  }
}

/** A provider's own labelled-period return (`windowHours` is its claim, never a verified interval).
 * Always qualified; partial history visibly reads "since launch", stale visibly reads "stale".
 * A window the provider did not report is unavailable, never a zero. */
export function reportedChangeCell(row: CatalogRow, windowHours: ReportedWindow): MetricCell {
  const change = row.reportedChanges.find(
    (entry): entry is ReportedChange =>
      (entry.status === "available" || entry.status === "stale") && entry.value.windowHours === windowHours,
  );
  if (!change)
    return { kind: "unavailable", title: `Unavailable: no ${windowHours}h return reported by ${provenanceLabel(row)}` };
  const staleSinceMs = change.status === "stale" ? change.staleSinceMs : undefined;
  const coverage = reportedCoverage(change, row.launchedAtMs);
  return {
    kind: "value",
    amount: change.value.amount,
    stale: staleSinceMs !== undefined,
    qualified: true,
    notes: [...coverage.note, ...(staleSinceMs === undefined ? [] : ["stale"])],
    title: `Provider-labelled ${windowHours}h price change. ${coverage.title} ${contextTitle(change.context, staleSinceMs)}`,
  };
}

/** The 24h column: a verified complete 24h return when there is one (strict `fixedDayChangeCell`);
 * otherwise the provider's 24h claim, qualified as such; otherwise the strict cell's unavailable reason.
 * The provider claim is never promoted to a verified complete return. */
export function dayChangeCell(row: CatalogRow): MetricCell {
  const verified = fixedDayChangeCell(row.change);
  if (verified.kind === "value") return verified;
  const reported = reportedChangeCell(row, 24);
  return reported.kind === "value" ? reported : verified;
}

/** Provider-reported USD supply valuation, not circulating market capitalization. A stale value is
 * shown, but marked as stale and qualified; a reported zero stays zero. */
export function supplyValueCell(observation: CatalogRow["supplyValueUsd"]): MetricCell {
  switch (observation.status) {
    case "available":
    case "stale": {
      const staleSinceMs = observation.status === "stale" ? observation.staleSinceMs : undefined;
      return {
        kind: "value",
        amount: observation.value.amount,
        stale: staleSinceMs !== undefined,
        qualified: staleSinceMs !== undefined,
        notes: [],
        title: `USD supply value. ${contextTitle(observation.context, staleSinceMs)}`,
      };
    }
    case "unavailable":
    case "inapplicable":
      return absentCell(observation);
    default:
      return assertNever(observation);
  }
}

/** Provider-reported USD price. Informational only: it grants no route, quote or trading capability.
 * A stale price stays visible but is visibly marked; a reported zero stays zero. */
export function priceCell(observation: CatalogRow["price"]): MetricCell {
  switch (observation.status) {
    case "available":
    case "stale": {
      const staleSinceMs = observation.status === "stale" ? observation.staleSinceMs : undefined;
      return {
        kind: "value",
        amount: observation.value.amount,
        stale: staleSinceMs !== undefined,
        qualified: staleSinceMs !== undefined,
        notes: staleSinceMs === undefined ? [] : ["stale"],
        title: `USD price. ${contextTitle(observation.context, staleSinceMs)}`,
      };
    }
    case "unavailable":
    case "inapplicable":
      return absentCell(observation);
    default:
      return assertNever(observation);
  }
}

/** Sort key of a rendered cell, so ordering follows exactly what is shown; unavailable sorts as unknown. */
export function cellAmount(cell: MetricCell): number | null {
  switch (cell.kind) {
    case "value":
      return cell.amount;
    case "unavailable":
      return null;
    default:
      return assertNever(cell);
  }
}

/** Catalog membership, not a verified launch venue or execution capability. */
export function provenanceLabel(row: CatalogRow): string {
  return row.provenance.map((source) => SOURCE_NAMES[source]).join(" · ");
}

/** The first reported observation's context, mirroring the previous single provider line. Market metrics
 * take priority; provider-labelled reported changes are consulted only after them, in reported order. */
export function observationLine(row: CatalogRow): string {
  const observations: ReadonlyArray<MetricObservation | CatalogRow["reportedChanges"][number]> = [
    row.price,
    row.volume,
    row.change,
    row.supplyValueUsd,
    ...row.reportedChanges,
  ];
  for (const observation of observations) {
    switch (observation.status) {
      case "available":
      case "stale": {
        const { context } = observation;
        return `${SOURCE_NAMES[context.source]} observation ${time(context.fetchedAtMs)} · ${
          context.measuredAtMs.kind === "some" ? "provider timestamp available" : "measurement time unknown"
        }${observation.status === "stale" ? " · stale" : ""}`;
      }
      case "unavailable":
      case "inapplicable":
        continue;
      default:
        return assertNever(observation);
    }
  }
  return "No market observations reported";
}

export function executionLine(row: CatalogRow): string | undefined {
  switch (row.execution.kind) {
    case "source-chain":
      return undefined;
    case "fork":
      return `Fork of chain ${row.execution.sourceChainId} at block ${row.execution.forkBlock.number}`;
    default:
      return assertNever(row.execution);
  }
}

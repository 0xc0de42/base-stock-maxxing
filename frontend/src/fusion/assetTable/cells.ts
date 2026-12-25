import bundledIcons from "../../../config/cstock-icons.json";
import {
  assertNever,
  type AssetObservationContext,
  type AssetRow,
  type AssetSource,
  type ReturnValue,
} from "@fusion/catalog-contracts";
import type { Address, Params } from "../core";
import type { Format } from "../shell/context";
import type { MetricColumn } from "./columns";

/** Presentation only: rounding happens here and nowhere upstream. Exact amounts stay in each title. */
export interface CellUi {
  t: (key: string, params?: Params) => string;
  zh: boolean;
  f: Format;
}

/** A metric as displayed: a value with its qualifications, or an explicit absence whose title gives the reason.
 * A missing observation never becomes a zero, and a reported zero stays a value. */
export type AssetCell =
  | {
      kind: "value";
      text: string;
      tone: "up" | "down" | "flat" | "plain";
      stale: boolean;
      qualified: boolean;
      notes: readonly string[];
      title: string;
    }
  | { kind: "missing"; title: string };

type UnitObservation = AssetRow["valuation"]["primary"];
type ReturnObservation = AssetRow["returns"]["1h"];
type FusionExtension = Extract<AssetRow["extension"], { kind: "fusion" }>;
type AnyObservation =
  | UnitObservation
  | ReturnObservation
  | AssetRow["supplyValue"]
  | AssetRow["volume24h"]
  | AssetRow["holders"]
  | FusionExtension["backing"];
type MissingObservation = Extract<AnyObservation, { status: "unavailable" | "inapplicable" }>;
type PresentObservation = Extract<AnyObservation, { status: "available" | "stale" }>;

const DAY_MS = 86_400_000;

const locale = (ui: CellUi) => (ui.zh ? "zh-CN" : "en-US");
const dateTime = (ui: CellUi, ms: number) => new Date(ms).toLocaleString(locale(ui));

/** Elapsed span for coverage notes: whole hours from one hour, otherwise minutes. */
function span(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours >= 48 && Number.isInteger(hours / 24)) return `${hours / 24}d`;
  return hours >= 1 ? `${Math.round(hours)}h` : `${Math.max(1, Math.round(ms / 60_000))}m`;
}
const windowLabel = (hours: number) => (hours % 24 === 0 && hours > 24 ? `${hours / 24}d` : `${hours}h`);

/** Display rounding of an exact decimal string. Unit values keep share-level precision. */
function unitAmount(ui: CellUi, amount: string): string {
  const value = Number(amount);
  if (value === 0) return "0";
  if (value >= 10_000) return ui.f.big(value);
  if (value >= 0.01) return new Intl.NumberFormat(locale(ui), { maximumFractionDigits: 6 }).format(value);
  return new Intl.NumberFormat(locale(ui), { maximumSignificantDigits: 4 }).format(value);
}

/** Totals (supply value, volume, backing): compact from ten thousand, two decimals below. */
function moneyAmount(ui: CellUi, amount: string): string {
  const value = Number(amount);
  if (value === 0) return "0";
  if (value >= 10_000) return ui.f.big(value);
  if (value >= 0.01) return new Intl.NumberFormat(locale(ui), { maximumFractionDigits: 2 }).format(value);
  return new Intl.NumberFormat(locale(ui), { maximumSignificantDigits: 2 }).format(value);
}

/** Exact raw token quantity with decimals, without floating point. */
export function rawUnits(raw: string, decimals: number): string {
  if (decimals === 0) return raw;
  const padded = raw.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals),
    fraction = padded.slice(-decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

const sourceName = (ui: CellUi, source: AssetSource) => ui.t(`table.source.${source}`);

/** Where a present observation comes from and when it was measured. An unknown time is left out, not guessed. */
function contextTitle(ui: CellUi, context: AssetObservationContext, staleSinceMs?: number): string {
  const source = sourceName(ui, context.source);
  // Fusion's own figures need no source line; another provider's do.
  const reported = context.source === "fusion" ? [] : [ui.t("table.title.reported", { source })];
  const measured =
    context.measuredAtMs.kind === "some"
      ? [ui.t("table.title.measured", { time: dateTime(ui, context.measuredAtMs.value) })]
      : [];
  const stale =
    staleSinceMs === undefined ? [] : [ui.t("table.title.staleSince", { time: dateTime(ui, staleSinceMs) })];
  return [...reported, ...measured, ...stale].join(" ");
}

function staleSince(observation: PresentObservation): number | undefined {
  return observation.status === "stale" ? observation.staleSinceMs : undefined;
}

function missingCell(ui: CellUi, observation: MissingObservation): AssetCell {
  switch (observation.status) {
    case "unavailable":
      return { kind: "missing", title: ui.t(`table.reasonTitle.${observation.reason}`) };
    case "inapplicable":
      return { kind: "missing", title: ui.t("table.reasonTitle.inapplicable") };
    default:
      return assertNever(observation);
  }
}

function value(
  text: string,
  observation: PresentObservation,
  parts: { tone?: "up" | "down" | "flat" | "plain"; qualified?: boolean; notes?: readonly string[]; title: string },
  ui: CellUi,
): AssetCell {
  const since = staleSince(observation);
  return {
    kind: "value",
    text,
    tone: parts.tone ?? "plain",
    stale: since !== undefined,
    qualified: (parts.qualified ?? false) || since !== undefined,
    notes: parts.notes ?? [],
    title: `${parts.title} ${contextTitle(ui, observation.context, since)}`.trimEnd(),
  };
}

/** Primary unit value with its basis always visible. A reference price is never shown as a market price. */
export function unitValueCell(ui: CellUi, row: AssetRow): AssetCell {
  const observation = row.valuation.primary;
  switch (observation.status) {
    case "available":
    case "stale": {
      const { amount, currency, basis } = observation.value;
      const alternatives = row.valuation.alternatives.flatMap((alternative) =>
        alternative.status === "available" || alternative.status === "stale"
          ? [
              ui.t("table.title.alternative", {
                value: `${alternative.value.amount} ${alternative.value.currency}`,
                basis: ui.t(`table.basis.${alternative.value.basis}`),
                source: sourceName(ui, alternative.context.source),
              }),
            ]
          : [],
      );
      return value(
        `${unitAmount(ui, amount)} ${currency}`,
        observation,
        {
          qualified: basis === "equity-reference",
          notes: [ui.t(`table.basis.${basis}`)],
          title: [
            ui.t(`table.basisTitle.${basis}`),
            ui.t("table.title.exact", { value: `${amount} ${currency}` }),
            ...alternatives,
          ].join(" "),
        },
        ui,
      );
    }
    case "unavailable":
    case "inapplicable":
      return missingCell(ui, observation);
    default:
      return assertNever(observation);
  }
}

function returnCoverage(ui: CellUi, change: ReturnValue): { qualified: boolean; notes: string[]; title: string } {
  const window = windowLabel(change.windowHours);
  switch (change.coverage) {
    case "complete":
      return { qualified: false, notes: [], title: ui.t("table.title.coverageComplete", { window }) };
    case "partial": {
      const covered =
        change.interval.kind === "some" ? span(change.interval.value.endMs - change.interval.value.startMs) : undefined;
      return {
        qualified: true,
        notes: [covered ? ui.t("table.note.covered", { span: covered, window }) : ui.t("table.note.partial")],
        title: covered
          ? ui.t("table.title.coveragePartial", { span: covered, window })
          : ui.t("table.title.coveragePartialUnknown", { window }),
      };
    }
    case "unknown":
      return { qualified: true, notes: [], title: ui.t("table.title.coverageUnknown", { window }) };
    default:
      return assertNever(change.coverage);
  }
}

/** A percentage-point change in a compatible unit-value or backing series, with its actual coverage. */
export function returnCell(ui: CellUi, observation: ReturnObservation): AssetCell {
  switch (observation.status) {
    case "available":
    case "stale": {
      const change = observation.value,
        amount = Number(change.amount),
        coverage = returnCoverage(ui, change);
      const interval =
        change.interval.kind === "some"
          ? [
              ui.t("table.title.interval", {
                from: dateTime(ui, change.interval.value.startMs),
                to: dateTime(ui, change.interval.value.endMs),
              }),
            ]
          : [];
      return value(
        ui.f.pct(amount / 100),
        observation,
        {
          tone: amount > 0 ? "up" : amount < 0 ? "down" : "flat",
          qualified: coverage.qualified,
          notes: coverage.notes,
          title: [
            coverage.title,
            ...interval,
            ui.t("table.title.returnBasis", { basis: ui.t(`table.basis.${change.basis}`), currency: change.currency }),
            ui.t("table.title.exactChange", { value: change.amount }),
          ].join(" "),
        },
        ui,
      );
    }
    case "unavailable":
    case "inapplicable":
      return missingCell(ui, observation);
    default:
      return assertNever(observation);
  }
}

/** Supply valuation with its supply basis. A provider valuation is never presented as circulating market cap. */
export function supplyValueCell(ui: CellUi, observation: AssetRow["supplyValue"]): AssetCell {
  switch (observation.status) {
    case "available":
    case "stale": {
      const supply = observation.value,
        exact = ui.t("table.title.exactAmount", { value: `${supply.amount} ${supply.currency}` });
      switch (supply.basis) {
        case "provider-reported-unknown-supply":
          return value(
            `${moneyAmount(ui, supply.amount)} ${supply.currency}`,
            observation,
            { qualified: true, title: `${ui.t(`table.supplyTitle.${supply.basis}`)} ${exact}` },
            ui,
          );
        case "total-supply":
        case "circulating-supply":
        case "share-supply":
          return value(
            `${moneyAmount(ui, supply.amount)} ${supply.currency}`,
            observation,
            {
              title: [
                ui.t(`table.supplyTitle.${supply.basis}`),
                ui.t("table.title.supply", { supply: rawUnits(supply.supply.raw, supply.supply.decimals) }),
                exact,
              ].join(" "),
            },
            ui,
          );
        default:
          return assertNever(supply);
      }
    }
    case "unavailable":
    case "inapplicable":
      return missingCell(ui, observation);
    default:
      return assertNever(observation);
  }
}

/** Trading volume over its reported interval and venues. Anything other than a complete 24h window is qualified. */
export function volumeCell(ui: CellUi, observation: AssetRow["volume24h"]): AssetCell {
  switch (observation.status) {
    case "available":
    case "stale": {
      const volume = observation.value,
        duration = volume.interval.endMs - volume.interval.startMs;
      const complete = volume.interval.coverage === "complete" && duration === DAY_MS;
      // Unknown coverage is explained in the title; an interval span alone would read as a full window.
      const notes =
        complete || volume.interval.coverage === "unknown"
          ? []
          : [ui.t("table.note.covered", { span: span(duration), window: "24h" })];
      return value(
        `${moneyAmount(ui, volume.amount)} ${volume.currency}`,
        observation,
        {
          qualified: !complete,
          notes,
          title: [
            ui.t(complete ? "table.title.volume" : "table.title.volumePartial", { venues: volume.venues.join(", ") }),
            ui.t("table.title.interval", {
              from: dateTime(ui, volume.interval.startMs),
              to: dateTime(ui, volume.interval.endMs),
            }),
            ui.t("table.title.exactAmount", { value: `${volume.amount} ${volume.currency}` }),
          ].join(" "),
        },
        ui,
      );
    }
    case "unavailable":
    case "inapplicable":
      return missingCell(ui, observation);
    default:
      return assertNever(observation);
  }
}

/** Vault backing at a chain block. Partial valuation stays visibly partial. */
export function backingCell(ui: CellUi, observation: FusionExtension["backing"]): AssetCell {
  switch (observation.status) {
    case "available":
    case "stale": {
      const backing = observation.value,
        partial = backing.coverage === "partial";
      return value(
        `${moneyAmount(ui, backing.amount)} ${backing.currency}`,
        observation,
        {
          qualified: partial,
          notes: partial
            ? [ui.t("table.note.valued", { valued: backing.valuedConstituents, total: backing.totalConstituents })]
            : [],
          title: [
            ui.t(partial ? "table.title.backingPartial" : "table.title.backingComplete", {
              valued: backing.valuedConstituents,
              total: backing.totalConstituents,
            }),
            ui.t("table.title.exactAmount", { value: `${backing.amount} ${backing.currency}` }),
          ].join(" "),
        },
        ui,
      );
    }
    case "unavailable":
    case "inapplicable":
      return missingCell(ui, observation);
    default:
      return assertNever(observation);
  }
}

/** The cell behind a metric column. Asset and type columns are rendered separately. */
export function metricCell(ui: CellUi, row: AssetRow, column: MetricColumn): AssetCell {
  switch (column) {
    case "unitValue":
      return unitValueCell(ui, row);
    case "return24h":
      return returnCell(ui, row.returns["24h"]);
    case "supplyValue":
      return supplyValueCell(ui, row.supplyValue);
    case "volume24h":
      return volumeCell(ui, row.volume24h);
    case "backing":
      return vaultCell(ui, row);
    default:
      return assertNever(column);
  }
}

/** Vault columns read the Fusion extension; other assets have no vault, which is not missing data. */
function vaultCell(ui: CellUi, row: AssetRow): AssetCell {
  switch (row.extension.kind) {
    case "fusion":
      return backingCell(ui, row.extension.backing);
    case "none":
      return missingCell(ui, { status: "inapplicable", reason: "not-a-product-metric" });
    default:
      return assertNever(row.extension);
  }
}

/** Economic type, then provider provenance. A Fusion portfolio is its own source, so it is not repeated. */
export function typeSourceText(ui: CellUi, row: AssetRow): string {
  const sources =
    row.classification === "fusion-portfolio" ? [] : row.provenance.map((source) => sourceName(ui, source));
  return [ui.t(`table.class.${row.classification}`), ...sources].join(" · ");
}

/** How old the listed prices are, when any of them is stale: one line for the list instead of a note per value.
 * The oldest stale measurement is named, so the line never makes a price look newer than it is. */
export function staleNotice(ui: CellUi, rows: readonly AssetRow[], nowMs: number): string | undefined {
  const present = rows
    .map((row) => row.valuation.primary)
    .filter((price) => price.status === "available" || price.status === "stale");
  const stale = present.filter((price) => price.status === "stale");
  if (!stale.length) return undefined;
  const measured = stale.flatMap(({ context }) =>
    context.measuredAtMs.kind === "some" ? [context.measuredAtMs.value] : [],
  );
  const age = nowMs - Math.min(...measured);
  if (measured.length !== stale.length || age < 0) return ui.t("table.pricesOutdated");
  return ui.t(stale.length === present.length ? "table.pricesUpdated" : "table.somePricesUpdated", {
    ago: ui.f.duration(age / 1000),
  });
}

/** Display source for a schema-validated image: https, relative demo images or inline raster data.
 * Plain http is not loaded on the secure page. */
const cStockIcons = new Set(bundledIcons);
export function rowImage(row: AssetRow): string | undefined {
  if (row.metadata.image.kind === "none") return undefined;
  const src = row.metadata.image.value;
  if (row.classification === "stock-token" && row.provenance.includes("stocks")) {
    const hash = /^https:\/\/metadata\.coinbase\.com\/equity_icons\/([a-f0-9]{64})\.png$/.exec(src)?.[1];
    if (hash && cStockIcons.has(hash)) return `/cstocks/${hash}.png`;
  }
  return src.startsWith("https://") || src.startsWith("/demo-images/") || src.startsWith("data:image/")
    ? src
    : undefined;
}

/** A reason this row cannot be acted on, or nothing when transaction review decides. Verified and
 * unverified capability are both rechecked in review, so neither repeats per row. */
export function blockedText(ui: CellUi, row: AssetRow): string | undefined {
  const capability = row.capabilities;
  switch (capability.status) {
    case "verified":
      return capability.funding && capability.redemption ? undefined : capabilityText(ui, row);
    case "unverified":
      return undefined;
    case "unavailable":
      return capabilityText(ui, row);
    default:
      return assertNever(capability);
  }
}

/** Deployment-scoped capability. Even a verified capability is rechecked during transaction review. */
export function capabilityText(ui: CellUi, row: AssetRow): string {
  const capability = row.capabilities;
  switch (capability.status) {
    case "verified":
      return ui.t(
        capability.funding && capability.redemption
          ? "table.cap.verified"
          : capability.funding
            ? "table.cap.fundingOnly"
            : capability.redemption
              ? "table.cap.redemptionOnly"
              : "table.cap.neither",
        { block: capability.block.number },
      );
    case "unverified":
      return ui.t("table.cap.unverified");
    case "unavailable":
      return ui.t(`table.cap.${capability.reason}`);
    default:
      return assertNever(capability);
  }
}

/** Creator role exactly as reported, with the creation date. Absent metadata stays absent. */
export function creatorText(ui: CellUi, row: AssetRow): string | undefined {
  const { creator, createdAtMs } = row.metadata;
  const parts = [
    ...(creator.kind === "some"
      ? [
          `${ui.t(`table.creator.${creator.value.role}`)} ${creator.value.address.slice(0, 6)}…${creator.value.address.slice(-4)}`,
        ]
      : []),
    ...(createdAtMs.kind === "some"
      ? [
          new Date(createdAtMs.value).toLocaleDateString(locale(ui), {
            year: "numeric",
            month: "short",
            day: "numeric",
            timeZone: "UTC",
          }),
        ]
      : []),
  ];
  return parts.length ? parts.join(" · ") : undefined;
}

export function creatorTitle(ui: CellUi, row: AssetRow): string | undefined {
  const { creator, createdAtMs } = row.metadata;
  const parts = [
    ...(creator.kind === "some" ? [`${ui.t(`table.creator.${creator.value.role}`)} ${creator.value.address}`] : []),
    ...(createdAtMs.kind === "some"
      ? [ui.t("table.title.created", { time: new Date(createdAtMs.value).toUTCString() })]
      : []),
  ];
  return parts.length ? parts.join(" · ") : undefined;
}

export const assetRowKey = (row: AssetRow) => `${row.identity.chainId}:${row.identity.address.toLowerCase()}`;
/** Token address; a fork keeps the source-chain address. */
export const rowAddress = (row: AssetRow): Address => `0x${row.identity.address.slice(2)}`;
/** The deployment that verified this row's registry identity, when it is an address. */
export function rowDeploymentAddress(row: AssetRow): Address | undefined {
  const id = (row.extension.kind === "fusion" ? row.extension.factory : undefined) ?? row.capabilities.deploymentId;
  return /^0x[0-9a-fA-F]{40}$/.test(id) ? `0x${id.slice(2)}` : undefined;
}
export const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

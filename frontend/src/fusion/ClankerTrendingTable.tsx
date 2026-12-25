"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { assertNever, type CatalogRow } from "@fusion/catalog-contracts";
import { BASE_CHAIN_ID } from "../config/constants";
import type { Address, AssetInfo } from "./core";
import {
  freshCatalogMetrics,
  sortAssetRows,
  type AssetSort,
  type AssetSortKey,
  type PickerScope,
} from "./catalog/selection";
import { SOURCE_NAMES, type CatalogSource } from "./catalog/types";
import {
  cellAmount,
  dayChangeCell,
  executionLine,
  observationLine,
  priceCell,
  provenanceLabel,
  reportedChangeCell,
  supplyValueCell,
  windowedCell,
  type MetricCell,
} from "./create/observationDisplay";

const money = (value?: number | null, unit = "USD") =>
  value == null
    ? "—"
    : new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(value) + " " + unit;
/** Token prices span many magnitudes; significant digits keep sub-cent prices from reading as zero. */
const usdPrice = (value: number) =>
  `${new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 4 }).format(value)} USD`;
const pct = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(1)}%`;
type MetricKey = Extract<AssetSortKey, "1h" | "4h" | "12h" | "24h" | "volume" | "mcap">;
const METRIC_KEYS: ReadonlySet<AssetSortKey> = new Set<MetricKey>(["1h", "4h", "12h", "24h", "volume", "mcap"]);
const isMetricKey = (key: AssetSortKey): key is MetricKey => METRIC_KEYS.has(key);
const REPORTED_KEYS: ReadonlySet<AssetSortKey> = new Set<MetricKey>(["1h", "4h", "12h", "24h"]);

/** The catalog cell behind each metric column. Rendering and sorting both read it, so order follows what is shown. */
function catalogCell(row: CatalogRow, key: MetricKey): MetricCell {
  switch (key) {
    case "1h":
      return reportedChangeCell(row, 1);
    case "4h":
      return reportedChangeCell(row, 4);
    case "12h":
      return reportedChangeCell(row, 12);
    case "24h":
      return dayChangeCell(row);
    case "volume":
      return windowedCell(row.volume);
    case "mcap":
      return supplyValueCell(row.supplyValueUsd);
    default:
      return assertNever(key);
  }
}

/** With catalog observations, metric columns sort by them alone; picker rows without one carry metadata only. */
function sortRows(assets: AssetInfo[], sort: AssetSort, observations?: ReadonlyMap<string, CatalogRow>): AssetInfo[] {
  if (!sort || !observations || !isMetricKey(sort.key)) return sortAssetRows(assets, sort);
  const key = sort.key;
  const value = (row: CatalogRow | undefined) => (row ? cellAmount(catalogCell(row, key)) : null);
  return assets
    .map((asset, index) => ({ asset, index, value: value(observations.get(asset.address.toLowerCase())) }))
    .sort((a, b) => {
      if (a.value === null || b.value === null)
        return a.value === null && b.value === null ? a.index - b.index : a.value === null ? 1 : -1;
      return (a.value - b.value) * (sort.dir === "asc" ? 1 : -1) || a.index - b.index;
    })
    .map((row) => row.asset);
}

/** Return columns are toned by sign (muted when absent or zero); USD columns keep the default color. */
function MetricTd({ cell, format, signed }: { cell: MetricCell; format(value: number): string; signed?: boolean }) {
  if (cell.kind === "unavailable")
    return (
      <td className={`px-3 py-3 text-right font-mono ${signed ? "text-[#9BA19A]" : ""}`} title={cell.title}>
        —
      </td>
    );
  const tone = !signed
    ? ""
    : cell.amount === 0
      ? "text-[#9BA19A]"
      : cell.amount > 0
        ? "text-[#2EBD85]"
        : "text-[#F6465D]";
  return (
    <td className={`px-3 py-3 text-right font-mono ${tone} ${cell.stale ? "opacity-60" : ""}`} title={cell.title}>
      <span className={cell.qualified ? "underline decoration-dotted underline-offset-4" : undefined}>
        {format(cell.amount)}
      </span>
      {cell.notes.length > 0 && (
        <span className="block whitespace-nowrap text-[10px] font-sans text-[#9BA19A]">{cell.notes.join(" · ")}</span>
      )}
    </td>
  );
}

/** Provider price as token-row context: informational, never a quote or trading capability. */
function PriceLine({ cell }: { cell: MetricCell }) {
  if (cell.kind === "unavailable")
    return (
      <div className="font-mono text-[10px] text-[#7C827C]" title={cell.title}>
        Provider price —
      </div>
    );
  return (
    <div className={`font-mono text-[10px] text-[#9BA19A] ${cell.stale ? "opacity-60" : ""}`} title={cell.title}>
      Provider price{" "}
      <span className={cell.qualified ? "underline decoration-dotted underline-offset-4" : undefined}>
        {usdPrice(cell.amount)}
      </span>
      {cell.notes.length > 0 && ` · ${cell.notes.join(" · ")}`}
    </div>
  );
}
type AssetSource = NonNullable<AssetInfo["sources"]>[number];

/** Catalog lists named in retained picker metadata: where an asset was listed, not a verified launch venue. */
function catalogMemberships(sources: readonly AssetSource[] = []): CatalogSource[] {
  return sources.flatMap((source) => {
    switch (source) {
      case "clanker":
      case "stocks":
        return [source];
      case "fusion":
      case "operator":
        return [];
      default:
        return assertNever(source);
    }
  });
}

/** An observed row names its provenance; otherwise a verified launch venue, then catalog membership retained without an observation. */
function sourceLabel(asset: AssetInfo, observed: CatalogRow | undefined): string {
  const operator = asset.sources?.includes("operator") === true;
  const stockSuffix = (stocksNamed: boolean) => (asset.category === "stock" && !stocksNamed ? " · Stock" : "");
  if (observed)
    return `${provenanceLabel(observed)}${operator ? " · Operator candidate" : ""}${stockSuffix(observed.provenance.includes("stocks"))}`;
  if (asset.launchVenue === "clanker") return `Clanker${stockSuffix(false)}`;
  const memberships = catalogMemberships(asset.sources);
  const named = [...memberships.map((source) => SOURCE_NAMES[source]), ...(operator ? ["Operator candidate"] : [])];
  return `${named.length ? named.join(" · ") : "Origin unverified"}${stockSuffix(memberships.includes("stocks"))}`;
}

const short = (value: string) => (value.startsWith("0x") ? `${value.slice(0, 6)}…${value.slice(-4)}` : value);
const created = (value?: string | null) =>
  !value || !Number.isFinite(Date.parse(value))
    ? "—"
    : new Date(value).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
const createdTitle = (value?: string | null) =>
  !value || !Number.isFinite(Date.parse(value))
    ? "Launch time not reported"
    : `Launched ${new Date(value).toUTCString()}`;
const names: Record<string, string> = {
  trending: "Blended trending discovery",
  recent: "Recent Clanker assets",
  clanker: "Clanker assets",
  stocks: "Stock candidates",
  all: "All assets",
  fusion: "Fusion portfolios",
  selected: "Selected assets",
};
const columns: Array<{ label: string; key?: AssetSortKey; numeric?: boolean }> = [
  { label: "#" },
  { label: "Token", key: "token" },
  { label: "Source / capability" },
  { label: "Creator", key: "creator" },
  { label: "Created", key: "created", numeric: true },
  { label: "1h", key: "1h", numeric: true },
  { label: "4h", key: "4h", numeric: true },
  { label: "12h", key: "12h", numeric: true },
  { label: "24h", key: "24h", numeric: true },
  { label: "Provider volume (24h, USD)", key: "volume", numeric: true },
  { label: "Provider supply value (USD)", key: "mcap", numeric: true },
];

/** Shared asset table. The old export name is retained for host compatibility. */
export function ClankerTrendingTable({
  assets,
  selected,
  toggle,
  full,
  loading,
  hasMore,
  error,
  loadMore,
  emptyLabel,
  feedLabel = "trending",
  browsing = false,
  visibleCount = assets.length,
  incomplete = false,
  onOpen,
  settlementUnit,
  observations,
}: {
  /** Catalog rows by lowercase address; their cells render the row's own observations. */
  observations?: ReadonlyMap<string, CatalogRow>;
  settlementUnit?: string;
  browsing?: boolean;
  emptyLabel?: string;
  feedLabel?: PickerScope | "recent";
  assets: AssetInfo[];
  selected: Address[];
  toggle(address: Address): void;
  full: boolean;
  loading: boolean;
  hasMore: boolean;
  error: string;
  loadMore(): void;
  visibleCount?: number;
  incomplete?: boolean;
  onOpen?(asset: AssetInfo): void;
}) {
  const root = useRef<HTMLDivElement>(null),
    end = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (!hasMore || loading) return;
    // Filters can hide every loaded row, which leaves nothing to scroll: keep reading until one matches.
    if (!end.current) {
      if (!error) loadMore();
      return;
    }
    const container = root.current;
    const observer =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(
            (entries) => {
              if (entries.some((entry) => entry.isIntersecting)) loadMore();
            },
            { root: container, rootMargin: "100px" },
          );
    observer?.observe(end.current);
    const check = () => {
      if (
        container &&
        end.current &&
        end.current.getBoundingClientRect().top <= container.getBoundingClientRect().bottom + 100
      )
        loadMore();
    };
    container?.addEventListener("scroll", check, { passive: true });
    check();
    return () => {
      observer?.disconnect();
      container?.removeEventListener("scroll", check);
    };
  }, [loading, hasMore, error, loadMore, assets.length, visibleCount]);
  const [sort, setSort] = useState<AssetSort>(null);
  const cycle = (key: AssetSortKey, numeric?: boolean) =>
    setSort((previous) => {
      const first = numeric ? "desc" : "asc";
      if (previous?.key !== key) return { key, dir: first };
      return previous.dir === first ? { key, dir: first === "asc" ? "desc" : "asc" } : null;
    });
  const rows = useMemo(
    () => sortRows(assets, sort, observations).slice(0, visibleCount),
    [assets, sort, visibleCount, observations],
  );
  return (
    <>
      <div ref={root} className="mt-3 max-h-[520px] overflow-auto border border-white/10" aria-label={names[feedLabel]}>
        <table className="w-full min-w-[1100px] text-left text-xs">
          <thead className="sticky top-0 z-10 bg-[#0A0C0B] text-[#9BA19A]">
            <tr>
              {columns.map(({ label, key, numeric }) => {
                if (!key)
                  return (
                    <th key={label} scope="col" className="whitespace-nowrap px-3 py-3 font-medium">
                      {label}
                    </th>
                  );
                const active = sort?.key === key,
                  Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
                return (
                  <th
                    key={label}
                    scope="col"
                    aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                    className={`whitespace-nowrap px-3 py-3 font-medium ${numeric && key !== "created" ? "text-right" : ""}`}
                  >
                    {observations && REPORTED_KEYS.has(key) && (
                      <span className="block text-[10px] font-normal text-[#7C827C]">Reported</span>
                    )}
                    <button
                      type="button"
                      title="Sort loaded matching candidates; later pages can change this order"
                      onClick={() => cycle(key, numeric)}
                      className={`inline-flex items-center gap-1 hover:text-white ${active ? "text-white" : ""}`}
                    >
                      {settlementUnit && key === "volume"
                        ? "Pool volume (≤24h)"
                        : settlementUnit && key === "mcap"
                          ? "Supply value"
                          : label}
                      <Icon aria-hidden className={`h-3 w-3 ${active ? "" : "opacity-40"}`} />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((asset, index) => {
              const picked = selected.some((address) => address.toLowerCase() === asset.address.toLowerCase());
              const data = asset.trending,
                metrics = freshCatalogMetrics(asset),
                disabled = !picked && full;
              const observed = observations?.get(asset.address.toLowerCase()),
                fork = observed && executionLine(observed);
              const activate = () => {
                if (browsing) onOpen?.(asset);
                else if (!disabled) toggle(asset.address);
              };
              return (
                <tr
                  ref={index === Math.max(0, rows.length - 8) ? end : undefined}
                  key={`${asset.chainId ?? BASE_CHAIN_ID}:${asset.address.toLowerCase()}`}
                  tabIndex={disabled ? undefined : 0}
                  aria-selected={browsing ? undefined : picked}
                  aria-disabled={disabled || undefined}
                  title={disabled ? "Selection is full — deselect an asset first" : asset.catalogNote}
                  onClick={activate}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      activate();
                    }
                  }}
                  className={`border-t border-white/10 outline-none focus-visible:bg-white/[0.08] ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-white/[0.04]"} ${picked ? "bg-lime-300/[0.08] shadow-[inset_3px_0_0_#bef264]" : ""}`}
                >
                  <td className={`px-3 py-3 font-mono ${picked ? "font-bold text-lime-300" : "text-[#9BA19A]"}`}>
                    {index + 1}
                  </td>
                  <td className="px-3 py-3">
                    <div className="flex items-center gap-2">
                      {asset.logoURI?.startsWith("https://") && (
                        <img
                          src={asset.logoURI}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="h-8 w-8 rounded-full object-cover"
                        />
                      )}
                      <div>
                        <div className="font-bold text-white">{asset.symbol}</div>
                        <div className="max-w-40 truncate text-[#9BA19A]" title={asset.name}>
                          {asset.name}
                        </div>
                        <div className="text-[10px] text-[#7C827C]" title={asset.address}>
                          {asset.version && `${asset.version.toUpperCase()} · `}
                          {short(asset.address)}
                        </div>
                        {observed && <PriceLine cell={priceCell(observed.price)} />}
                      </div>
                    </div>
                  </td>
                  <td className="max-w-52 px-3 py-3">
                    <div>
                      {asset.fusionRegistration ? "Fusion · " : ""}
                      {sourceLabel(asset, observed)}
                    </div>
                    <div className="text-[#9BA19A]" title={asset.capability?.reason}>
                      Capability:{" "}
                      {asset.capability?.inKind === "available" ? "in-kind reviewed" : "check in launch review"}
                    </div>
                    {asset.statsBlock !== undefined && (
                      <div className="text-[10px] text-[#7C827C]">Pool observations at block {asset.statsBlock}</div>
                    )}
                    {observed ? (
                      <div className="text-[10px] text-[#7C827C]">{observationLine(observed)}</div>
                    ) : (
                      metrics && (
                        <div className="text-[10px] text-[#7C827C]">
                          {metrics.source} observation {new Date(metrics.observedAt).toLocaleTimeString()} ·{" "}
                          {metrics.marketUpdatedAt ? "provider timestamp available" : "market update time unknown"}
                        </div>
                      )
                    )}
                    {fork && <div className="text-[10px] text-[#7C827C]">{fork}</div>}
                  </td>
                  <td className="px-3 py-3" title={data?.creator ?? undefined}>
                    {data?.creator ? short(data.creator) : "—"}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3" title={createdTitle(data?.createdAt)}>
                    {created(data?.createdAt)}
                  </td>
                  {observed ? (
                    <>
                      {(["1h", "4h", "12h", "24h"] as const).map((key) => (
                        <MetricTd key={key} cell={catalogCell(observed, key)} format={pct} signed />
                      ))}
                      <MetricTd cell={catalogCell(observed, "volume")} format={(value) => money(value)} />
                      <MetricTd cell={catalogCell(observed, "mcap")} format={(value) => money(value)} />
                    </>
                  ) : (
                    <>
                      {[0, 1, 2, 3].map((i) => {
                        const value = data?.changes?.[i] ?? (settlementUnit ? null : metrics?.changes?.[i]);
                        return (
                          <td
                            key={i}
                            className={`px-3 py-3 text-right font-mono ${value == null || value === 0 ? "text-[#9BA19A]" : value > 0 ? "text-[#2EBD85]" : "text-[#F6465D]"}`}
                          >
                            {value == null ? "—" : pct(value)}
                          </td>
                        );
                      })}
                      <td className="px-3 py-3 text-right font-mono">
                        {money(settlementUnit ? data?.volume : metrics?.volume24hUsd, settlementUnit)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono">
                        {money(settlementUnit ? asset.marketCap : metrics?.supplyValueUsd, settlementUnit)}
                      </td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
        {!rows.length && !loading && !hasMore && (
          <p className="p-4 text-sm text-[#9BA19A]">{emptyLabel ?? "No matching assets in the loaded pages."}</p>
        )}
        {(loading || (!rows.length && hasMore)) && (
          <p role="status" className="p-3 text-sm">
            Loading catalog sources…
          </p>
        )}
        {!hasMore && !loading && rows.length > 0 && (
          <p className="p-3 text-xs text-[#9BA19A]">
            {incomplete || error
              ? "Available rows shown; catalog coverage is incomplete."
              : feedLabel === "selected"
                ? `${assets.length} matching selected assets`
                : `${assets.length} matching candidates in the available source coverage.`}
          </p>
        )}
      </div>
      {observations && (
        <p className="mt-2 text-xs leading-5 text-[#7C827C]">
          Changes are provider-reported. ‘Since launch’ indicates shorter history. Dotted values carry qualifications.
          Dimmed values are stale.
        </p>
      )}
    </>
  );
}

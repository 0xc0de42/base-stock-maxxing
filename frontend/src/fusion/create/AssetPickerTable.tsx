"use client";
import { useMemo, useRef } from "react";
import { none, type AssetRow } from "@fusion/catalog-contracts";
import { emptyAssetView, type AssetDataValue } from "../assets/store";
import { AssetListEdge } from "../assetTable/AssetListEdge";
import {
  blockedText,
  creatorTitle,
  metricCell,
  pickBlockedText,
  rowAddress,
  rowImage,
  shortAddress,
  typeSourceText,
} from "../assetTable/cells";
import { assetColumns, columnLabelKey, metricColumns } from "../assetTable/columns";
import { MetricValue } from "../assetTable/MetricValue";
import { useInfiniteRows, type RowViewport } from "../assetTable/useInfiniteRows";
import type { Address, AssetInfo } from "../core";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";

/** A delivered snapshot row, or a selected asset without a current row (identity only, no observations). */
export type PickerTableRow = { kind: "row"; row: AssetRow } | { kind: "retained"; asset: AssetInfo };

/** Server rows load at both edges of the retained window; local rows (Selected) are a short draft list. */
type PickerTableList = { kind: "infinite"; data: AssetDataValue; resetKey: string } | { kind: "local" };

/** L2 columns: the shared data columns only. Vault backing never appears here. */
const COLUMNS = assetColumns("picker");
const METRIC_COLUMNS = metricColumns("picker");

/** Columns a phone shows under the asset instead of beside it. */
const stacked = (column: string) => column !== "asset";

const identity = (item: PickerTableRow) => (item.kind === "row" ? item.row.identity.address : item.asset.address);
const rowAddressOf = (item: PickerTableRow): Address =>
  item.kind === "row" ? rowAddress(item.row) : item.asset.address;

/** Selection table for basket constituents. Row order is the server's; the whole row toggles selection. */
export function AssetPickerTable({
  ui,
  rows,
  list,
  label,
  selected,
  full,
  toggle,
  blocked,
  loading,
  emptyLabel,
}: {
  ui: Ui;
  rows: readonly PickerTableRow[];
  list: PickerTableList;
  label: string;
  selected: ReadonlySet<string>;
  full: boolean;
  toggle: (address: Address) => void;
  /** A reason this asset cannot be a constituent (e.g. the settlement token itself). */
  blocked: (address: Address) => string | undefined;
  loading: boolean;
  emptyLabel: string;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLTableSectionElement | null>(null);
  const headRef = useRef<HTMLTableSectionElement | null>(null);
  const viewport = useMemo<RowViewport>(() => ({ kind: "element", ref: scrollRef }), []);
  const keys = useMemo(() => rows.map(identity), [rows]);
  const infinite = list.kind === "infinite";
  const data = infinite ? list.data : emptyAssetView;
  const geometry = useInfiniteRows({
    data,
    keys,
    viewport,
    listRef: bodyRef,
    stickyRef: headRef,
    estimatePx: 72,
    virtualize: infinite,
    track: infinite,
    resetKey: infinite ? list.resetKey : "local",
  });
  const firstRank = infinite ? data.startRow + 1 : 1;
  // One cell only: spanning the columns a phone hides would bring them back as empty fixed-width columns.
  const spacer = (height: number) =>
    height ? (
      <tr aria-hidden="true">
        <td style={{ height, padding: 0, border: 0 }} />
      </tr>
    ) : null;
  return (
    <div
      ref={scrollRef}
      className="mt-3 max-h-[520px] overflow-auto border border-white/10 [overflow-anchor:none]"
      aria-label={label}
      aria-busy={loading}
    >
      {infinite && rows.length ? (
        <AssetListEdge ui={ui} data={data} edge="start" sentinel={geometry.topSentinel} />
      ) : null}
      {/* Phones stack the figures under the asset; from `sm` up every column has room. Phone columns are fixed:
          sized by content, they would change with the rendered rows, re-wrap the others and never settle. */}
      <table className="w-full table-fixed text-left text-xs sm:min-w-[720px] sm:table-auto">
        <thead ref={headRef} className="sticky top-0 z-10 bg-panel text-muted">
          <tr>
            {/* Room for a five-digit rank. */}
            <th scope="col" className="w-[60px] whitespace-nowrap px-3 py-3 font-medium sm:w-auto">
              #
            </th>
            {COLUMNS.map((column) => (
              <th
                key={column}
                scope="col"
                className={cx(
                  "whitespace-nowrap px-3 py-3 font-medium",
                  column !== "asset" && "text-right",
                  stacked(column) && "hidden sm:table-cell",
                )}
              >
                {ui.t(columnLabelKey(column))}
              </th>
            ))}
          </tr>
        </thead>
        <tbody ref={bodyRef}>
          {spacer(geometry.padTop)}
          {rows.slice(geometry.start, geometry.end).map((item, offset) => {
            const address = rowAddressOf(item),
              key = address.toLowerCase();
            const unavailable = item.kind === "row" ? pickBlockedText(ui, item.row) : none();
            const picked = selected.has(key),
              reason = blocked(address) ?? (unavailable.kind === "some" ? unavailable.value : undefined),
              disabled = !picked && (full || !!reason);
            const activate = () => {
              if (!disabled) toggle(address);
            };
            return (
              <tr
                key={identity(item)}
                data-row-key={identity(item)}
                tabIndex={disabled ? undefined : 0}
                aria-selected={picked}
                aria-disabled={disabled || undefined}
                title={reason ?? (disabled ? ui.t("table.picker.full") : undefined)}
                onClick={activate}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    activate();
                  }
                }}
                className={cx(
                  "border-t border-white/10 align-top outline-none focus-visible:bg-white/[0.08]",
                  disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-white/[0.04]",
                  picked && "bg-lime-300/[0.08] shadow-[inset_3px_0_0_#bef264]",
                )}
              >
                <td className={cx("px-3 py-3 font-mono", picked ? "font-bold text-lime-300" : "text-muted")}>
                  {firstRank + geometry.start + offset}
                </td>
                {item.kind === "row" ? (
                  <LoadedCells ui={ui} row={item.row} />
                ) : (
                  <RetainedCells ui={ui} asset={item.asset} />
                )}
              </tr>
            );
          })}
          {spacer(geometry.padBottom)}
        </tbody>
      </table>
      {!rows.length && !loading && <p className="p-4 text-sm text-muted">{emptyLabel}</p>}
      {loading && (
        <div role="status" className="divide-y divide-white/10">
          <span className="sr-only">{ui.t("table.status.loadingAssets")}</span>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} aria-hidden="true" className="flex h-[72px] items-center gap-2 px-3">
              <span className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-white/10" />
              <span className="flex-1 space-y-2">
                <span className="block h-3 w-24 animate-pulse bg-white/10" />
                <span className="block h-3 w-40 animate-pulse bg-white/[0.06]" />
              </span>
              <span className="h-3 w-16 animate-pulse bg-white/10" />
            </div>
          ))}
        </div>
      )}
      {infinite && !loading ? (
        <AssetListEdge
          ui={ui}
          data={data}
          edge="end"
          sentinel={geometry.bottomSentinel}
          className="border-t border-white/10 px-3 py-2"
        />
      ) : null}
    </div>
  );
}

/** Symbol and name on one line. On a phone both are cut to the fixed column; the symbol keeps most of it. */
function AssetName({ symbol, name }: { symbol: string; name?: string }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="font-bold text-white max-sm:max-w-[60%] max-sm:shrink-0 max-sm:truncate" title={symbol}>
        {symbol}
      </span>
      {name && (
        <span className="max-w-40 truncate text-muted" title={name}>
          {name}
        </span>
      )}
    </div>
  );
}

/** Identity with type/source beside it. Creator and date stay in the row's details (title); only an
 * actual blocked capability is spelled out per row. */
function LoadedCells({ ui, row }: { ui: Ui; row: AssetRow }) {
  const image = rowImage(row),
    type = typeSourceText(ui, row),
    blockedReason = blockedText(ui, row),
    created = creatorTitle(ui, row);
  return (
    <>
      <td className="px-3 py-3">
        <div className="flex items-center gap-2" title={created.kind === "some" ? created.value : undefined}>
          {/* The tile holds the image's place, so names line up before and without it. */}
          <span aria-hidden="true" className="h-8 w-8 shrink-0 overflow-hidden rounded-full bg-white/10">
            {image.kind === "some" && (
              <img
                src={image.value}
                alt=""
                loading="lazy"
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            )}
          </span>
          <div className="min-w-0 max-sm:flex-1">
            <AssetName symbol={row.metadata.symbol} name={row.metadata.name} />
            <div className="text-micro text-dim">
              {type} · <span title={row.identity.address}>{shortAddress(row.identity.address)}</span>
            </div>
            {blockedReason.kind === "some" && <div className="text-micro text-warning">{blockedReason.value}</div>}
          </div>
        </div>
        <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 sm:hidden">
          {METRIC_COLUMNS.map((column) => (
            <div key={column} className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
              <dt className="text-micro text-dim">{ui.t(columnLabelKey(column))}</dt>
              <dd className="min-w-0">
                <MetricValue ui={ui} cell={metricCell(ui, row, column)} layout="inline" className="flex-wrap" />
              </dd>
            </div>
          ))}
        </dl>
      </td>
      {METRIC_COLUMNS.map((column) => (
        <td key={column} className={cx("px-3 py-3 text-right", stacked(column) && "hidden sm:table-cell")}>
          <MetricValue ui={ui} cell={metricCell(ui, row, column)} />
        </td>
      ))}
    </>
  );
}

/** A selection without a current row. Its metrics are not shown from an older snapshot. */
function RetainedCells({ ui, asset }: { ui: Ui; asset: AssetInfo }) {
  return (
    <>
      <td className="px-3 py-3">
        <AssetName symbol={asset.symbol} name={asset.name} />
        <div className="text-micro text-dim">
          {ui.t("table.picker.retainedType")} · <span title={asset.address}>{shortAddress(asset.address)}</span>
        </div>
        <p className="mt-2 text-muted sm:hidden">{ui.t("table.picker.retainedMetrics")}</p>
      </td>
      <td colSpan={METRIC_COLUMNS.length} className="hidden px-3 py-3 text-muted sm:table-cell">
        {ui.t("table.picker.retainedMetrics")}
      </td>
    </>
  );
}

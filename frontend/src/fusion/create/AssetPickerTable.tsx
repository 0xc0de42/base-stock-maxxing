"use client";
import { useMemo, useRef } from "react";
import type { AssetRow } from "@fusion/catalog-contracts";
import { emptyAssetView, type AssetDataValue } from "../assets/store";
import { AssetListEdge } from "../assetTable/AssetListEdge";
import { blockedText, creatorTitle, metricCell, rowAddress, rowImage, shortAddress, typeSourceText } from "../assetTable/cells";
import { assetColumns, columnLabelKey, metricColumns } from "../assetTable/columns";
import { MetricValue } from "../assetTable/MetricValue";
import { useInfiniteRows, type RowViewport } from "../assetTable/useInfiniteRows";
import type { Address, AssetInfo } from "../core";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";

/** A delivered snapshot row, or a selected asset without a current row (identity only, no observations). */
export type PickerTableRow = { kind: "row"; row: AssetRow } | { kind: "retained"; asset: AssetInfo };

/** Server rows load at both edges of the retained window; local rows (Selected) are a short draft list. */
export type PickerTableList = { kind: "infinite"; data: AssetDataValue; resetKey: string } | { kind: "local" };

/** L2 columns: the shared data columns only. Vault backing never appears here. */
const COLUMNS = assetColumns("picker");
const METRIC_COLUMNS = metricColumns("picker");

const identity = (item: PickerTableRow) => item.kind === "row" ? item.row.identity.address : item.asset.address;
const rowAddressOf = (item: PickerTableRow): Address => item.kind === "row" ? rowAddress(item.row) : item.asset.address;

/** Selection table for basket constituents. Row order is the server's; the whole row toggles selection. */
export function AssetPickerTable({ ui, rows, list, label, selected, full, toggle, blocked, loading, emptyLabel }: {
  ui: Ui; rows: readonly PickerTableRow[]; list: PickerTableList; label: string;
  selected: ReadonlySet<string>; full: boolean; toggle: (address: Address) => void;
  /** A reason this asset cannot be a constituent (e.g. the settlement token itself). */
  blocked: (address: Address) => string | undefined;
  loading: boolean; emptyLabel: string;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLTableSectionElement | null>(null);
  const headRef = useRef<HTMLTableSectionElement | null>(null);
  const viewport = useMemo<RowViewport>(() => ({ kind: "element", ref: scrollRef }), []);
  const keys = useMemo(() => rows.map(identity), [rows]);
  const infinite = list.kind === "infinite";
  const data = infinite ? list.data : emptyAssetView;
  const geometry = useInfiniteRows({ data, keys, viewport, listRef: bodyRef, stickyRef: headRef, estimatePx: 72, virtualize: infinite, track: infinite,
    resetKey: infinite ? list.resetKey : "local" });
  const firstRank = infinite ? data.startRow + 1 : 1;
  const spacer = (height: number) => height ? (
    <tr aria-hidden="true"><td colSpan={COLUMNS.length + 1} style={{ height, padding: 0, border: 0 }} /></tr>
  ) : null;
  return (
    <div ref={scrollRef} className="mt-3 max-h-[520px] overflow-auto border border-white/10 [overflow-anchor:none]" aria-label={label} aria-busy={loading}>
      {infinite && rows.length ? <AssetListEdge ui={ui} data={data} edge="start" sentinel={geometry.topSentinel} className="px-3 py-2" /> : null}
      <table className="w-full min-w-[720px] text-left text-xs">
        <thead ref={headRef} className="sticky top-0 z-10 bg-[#0A0C0B] text-[#9BA19A]">
          <tr>
            <th scope="col" className="whitespace-nowrap px-3 py-3 font-medium">#</th>
            {COLUMNS.map(column => (
              <th key={column} scope="col" className={cx("whitespace-nowrap px-3 py-3 font-medium", column !== "asset" && "text-right")}>
                {ui.t(columnLabelKey(column))}
              </th>
            ))}
          </tr>
        </thead>
        <tbody ref={bodyRef}>
          {spacer(geometry.padTop)}
          {rows.slice(geometry.start, geometry.end).map((item, offset) => {
            const address = rowAddressOf(item), key = address.toLowerCase();
            const picked = selected.has(key), reason = blocked(address), disabled = !picked && (full || !!reason);
            const activate = () => { if (!disabled) toggle(address); };
            return (
              <tr key={identity(item)} data-row-key={identity(item)} tabIndex={disabled ? undefined : 0} aria-selected={picked} aria-disabled={disabled || undefined}
                title={reason ?? (disabled ? ui.t("table.picker.full") : undefined)}
                onClick={activate} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); } }}
                className={cx("border-t border-white/10 align-top outline-none focus-visible:bg-white/[0.08]",
                  disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-white/[0.04]",
                  picked && "bg-lime-300/[0.08] shadow-[inset_3px_0_0_#bef264]")}>
                <td className={cx("px-3 py-3 font-mono", picked ? "font-bold text-lime-300" : "text-[#9BA19A]")}>{firstRank + geometry.start + offset}</td>
                {item.kind === "row" ? <LoadedCells ui={ui} row={item.row} /> : <RetainedCells ui={ui} asset={item.asset} />}
              </tr>
            );
          })}
          {spacer(geometry.padBottom)}
        </tbody>
      </table>
      {!rows.length && !loading && <p className="p-4 text-sm text-[#9BA19A]">{emptyLabel}</p>}
      {loading && <p role="status" className="p-3 text-sm">{ui.t("table.status.loadingAssets")}</p>}
      {infinite && !loading ? <AssetListEdge ui={ui} data={data} edge="end" sentinel={geometry.bottomSentinel} className="border-t border-white/10 px-3 py-2" /> : null}
    </div>
  );
}

/** Identity with type/source beside it. Creator and date stay in the row's details (title); only an
 * actual blocked capability is spelled out per row. */
function LoadedCells({ ui, row }: { ui: Ui; row: AssetRow }) {
  const image = rowImage(row), type = typeSourceText(ui, row), blockedReason = blockedText(ui, row);
  return (
    <>
      <td className="px-3 py-3">
        <div className="flex items-center gap-2" title={creatorTitle(ui, row)}>
          {image && <img src={image} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-8 w-8 rounded-full object-cover" />}
          <div className="min-w-0">
            <div className="flex items-baseline gap-2">
              <span className="font-bold text-white">{row.metadata.symbol}</span>
              <span className="max-w-40 truncate text-[#9BA19A]" title={row.metadata.name}>{row.metadata.name}</span>
            </div>
            <div className="text-[10px] text-[#7C827C]">
              {type.type} · {type.sources} · <span title={row.identity.address}>{shortAddress(row.identity.address)}</span>
            </div>
            {blockedReason && <div className="text-[10px] text-[#F0B90B]">{blockedReason}</div>}
          </div>
        </div>
      </td>
      {METRIC_COLUMNS.map(column => (
        <td key={column} className="px-3 py-3 text-right">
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
        <div className="flex items-baseline gap-2">
          <span className="font-bold text-white">{asset.symbol}</span>
          {asset.name && <span className="max-w-40 truncate text-[#9BA19A]" title={asset.name}>{asset.name}</span>}
        </div>
        <div className="text-[10px] text-[#7C827C]">
          {ui.t("table.picker.retainedType")} · <span title={asset.address}>{shortAddress(asset.address)}</span>
        </div>
      </td>
      <td colSpan={METRIC_COLUMNS.length} className="px-3 py-3 text-[#9BA19A]">{ui.t("table.picker.retainedMetrics")}</td>
    </>
  );
}

"use client";
import type { AssetRow } from "@fusion/catalog-contracts";
import { capabilityText, creatorText, creatorTitle, executionText, metricCell, rowAddress, shortAddress, typeSourceText } from "../assetTable/cells";
import { assetColumns, columnLabelKey, type AssetColumn } from "../assetTable/columns";
import { MetricValue } from "../assetTable/MetricValue";
import type { Address, AssetInfo } from "../core";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";

/** A delivered snapshot row, or a selected asset outside the loaded pages (identity only, no observations). */
export type PickerTableRow = { kind: "row"; row: AssetRow } | { kind: "retained"; asset: AssetInfo };

/** L2 columns: the shared data columns only. Vault backing and Vault 7d never appear here. */
const COLUMNS = assetColumns("picker");
type MetricColumn = Exclude<AssetColumn, "asset" | "type">;
const METRIC_COLUMNS = COLUMNS.filter((column): column is MetricColumn => column !== "asset" && column !== "type");

const rowKey = (item: PickerTableRow) => item.kind === "row" ? `${item.row.identity.chainId}:${item.row.identity.address.toLowerCase()}`
  : `retained:${item.asset.chainId ?? ""}:${item.asset.address.toLowerCase()}`;
const rowAddressOf = (item: PickerTableRow): Address => item.kind === "row" ? rowAddress(item.row) : item.asset.address;

/** Selection table for basket constituents. Row order is the server's; the whole row toggles selection. */
export function AssetPickerTable({ ui, rows, firstIndex, label, selected, full, toggle, blocked, loading, emptyLabel }: {
  ui: Ui; rows: readonly PickerTableRow[]; firstIndex: number; label: string;
  selected: ReadonlySet<string>; full: boolean; toggle: (address: Address) => void;
  /** A reason this asset cannot be a constituent (e.g. the settlement token itself). */
  blocked: (address: Address) => string | undefined;
  loading: boolean; emptyLabel: string;
}) {
  return (
    <div className="mt-3 max-h-[520px] overflow-auto border border-white/10" aria-label={label} aria-busy={loading}>
      <table className="w-full min-w-[1100px] text-left text-xs">
        <thead className="sticky top-0 z-10 bg-[#0A0C0B] text-[#9BA19A]">
          <tr>
            <th scope="col" className="whitespace-nowrap px-3 py-3 font-medium">#</th>
            {COLUMNS.map(column => (
              <th key={column} scope="col" className={cx("whitespace-nowrap px-3 py-3 font-medium", column !== "asset" && column !== "type" && "text-right")}>
                {ui.t(columnLabelKey(column))}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((item, index) => {
            const address = rowAddressOf(item), key = address.toLowerCase();
            const picked = selected.has(key), reason = blocked(address), disabled = !picked && (full || !!reason);
            const activate = () => { if (!disabled) toggle(address); };
            return (
              <tr key={rowKey(item)} tabIndex={disabled ? undefined : 0} aria-selected={picked} aria-disabled={disabled || undefined}
                title={reason ?? (disabled ? ui.t("table.picker.full") : undefined)}
                onClick={activate} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); } }}
                className={cx("border-t border-white/10 align-top outline-none focus-visible:bg-white/[0.08]",
                  disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-white/[0.04]",
                  picked && "bg-lime-300/[0.08] shadow-[inset_3px_0_0_#bef264]")}>
                <td className={cx("px-3 py-3 font-mono", picked ? "font-bold text-lime-300" : "text-[#9BA19A]")}>{firstIndex + index + 1}</td>
                {item.kind === "row" ? <LoadedCells ui={ui} row={item.row} /> : <RetainedCells ui={ui} asset={item.asset} />}
              </tr>
            );
          })}
        </tbody>
      </table>
      {!rows.length && !loading && <p className="p-4 text-sm text-[#9BA19A]">{emptyLabel}</p>}
      {loading && <p role="status" className="p-3 text-sm">{ui.t("table.status.loadingAssets")}</p>}
    </div>
  );
}

function LoadedCells({ ui, row }: { ui: Ui; row: AssetRow }) {
  const image = row.metadata.image.kind === "some" && row.metadata.image.value.startsWith("https://") ? row.metadata.image.value : undefined;
  const type = typeSourceText(ui, row), creator = creatorText(ui, row), fork = executionText(ui, row);
  return (
    <>
      <td className="px-3 py-3">
        <div className="flex items-center gap-2" title={creatorTitle(ui, row)}>
          {image && <img src={image} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-8 w-8 rounded-full object-cover" />}
          <div className="min-w-0">
            <div className="font-bold text-white">{row.metadata.symbol}</div>
            <div className="max-w-40 truncate text-[#9BA19A]" title={row.metadata.name}>{row.metadata.name}</div>
            <div className="text-[10px] text-[#7C827C]" title={row.identity.address}>{shortAddress(row.identity.address)}</div>
            {creator && <div className="text-[10px] text-[#7C827C]">{creator}</div>}
          </div>
        </div>
      </td>
      {/* Every row of a snapshot shares one execution context; the picker states it once below the table. */}
      <td className="max-w-52 px-3 py-3" title={fork}>
        <div>{type.type}</div>
        <div className="text-[#9BA19A]">{type.sources}</div>
        <div className="text-[10px] text-[#7C827C]">{capabilityText(ui, row)}</div>
      </td>
      {METRIC_COLUMNS.map(column => (
        <td key={column} className="px-3 py-3 text-right">
          <MetricValue ui={ui} cell={metricCell(ui, row, column)} />
        </td>
      ))}
    </>
  );
}

/** A selection kept from an earlier page, scope or draft. Its metrics are not shown from an older snapshot. */
function RetainedCells({ ui, asset }: { ui: Ui; asset: AssetInfo }) {
  return (
    <>
      <td className="px-3 py-3">
        <div className="font-bold text-white">{asset.symbol}</div>
        {asset.name && <div className="max-w-40 truncate text-[#9BA19A]" title={asset.name}>{asset.name}</div>}
        <div className="text-[10px] text-[#7C827C]" title={asset.address}>{shortAddress(asset.address)}</div>
      </td>
      <td className="max-w-52 px-3 py-3 text-[#9BA19A]">{ui.t("table.picker.retainedType")}</td>
      <td colSpan={METRIC_COLUMNS.length} className="px-3 py-3 text-[#9BA19A]">{ui.t("table.picker.retainedMetrics")}</td>
    </>
  );
}

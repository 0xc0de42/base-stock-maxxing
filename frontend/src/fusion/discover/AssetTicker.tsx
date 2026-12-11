"use client";
import type { AssetRow } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import { assetRowKey, metricCell, rowAddress } from "../assetTable/cells";
import { MetricValue } from "../assetTable/MetricValue";
import type { Ui } from "../shell/context";
import { TokenAvatar } from "../ui/TokenAvatar";
import { ACCENT_TEXT } from "../ui/tokens";

/** Product ticker: the first registered Fusion portfolios of the Discover snapshot, in server order.
 * Values are the rows' own observations; a missing value shows its reason. */
export function AssetTicker({ ui, data, open }: { ui: Ui; data: AssetDataValue; open?: (row: AssetRow) => void }) {
  const rows = data.ticker;
  if (!rows.length) return null;
  return <div role="region" aria-label={ui.t("table.ticker.label")} className="flex overflow-x-auto border-b border-white/10 bg-black/40 py-2">
    {rows.map((row, i) => {
      const address = rowAddress(row), symbol = row.metadata.symbol;
      const image = row.metadata.image.kind === "some" ? row.metadata.image.value : undefined;
      return <button type="button" key={assetRowKey(row)} disabled={!open} onClick={() => open?.(row)}
        className="flex shrink-0 items-center gap-2 border-r border-white/10 px-4 font-mono text-xs hover:bg-white/[0.03]">
        <TokenAvatar seed={address} symbol={symbol} src={image} size="xs" /><span className={ACCENT_TEXT}>#{i + 1} Fusion</span><span className="font-bold">{symbol}</span>
        <MetricValue ui={ui} cell={metricCell(ui, row, "unitValue")} layout="inline" />
      </button>;
    })}
  </div>;
}

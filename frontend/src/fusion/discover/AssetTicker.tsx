"use client";
import type { AssetRow } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import { assetRowKey, metricCell, rowAddress } from "../assetTable/cells";
import { MetricValue } from "../assetTable/MetricValue";
import type { Ui } from "../shell/context";
import { TokenAvatar } from "../ui/TokenAvatar";
import { NewsStrip } from "./NewsStrip";

const launchDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/** Portfolio news from the registered Fusion rows of the Discover snapshot, in server order.
 * Values are the rows' own observations; a missing value shows its reason. */
export function AssetTicker({ ui, data, open }: { ui: Ui; data: AssetDataValue; open?: (row: AssetRow) => void }) {
  const rows = data.ticker;
  if (!rows.length) return null;
  return <NewsStrip label={ui.t("table.ticker.label")}
    labels={{ updates: ui.t("news.updates") }}
    items={rows.map(row => {
      const { symbol, createdAtMs } = row.metadata;
      const image = row.metadata.image.kind === "some" ? row.metadata.image.value : undefined;
      const created = row.execution.kind !== "fork" && createdAtMs.kind === "some" ? createdAtMs.value : undefined;
      return {
        key: assetRowKey(row),
        open: open ? () => open(row) : undefined,
        content: <>
          <TokenAvatar seed={rowAddress(row)} symbol={symbol} src={image} size="xs" />
          {created === undefined
            ? <span><span className="font-bold">{symbol}</span> · {ui.t("stat.backing")} <MetricValue ui={ui} cell={metricCell(ui, row, "backing")} layout="inline" /></span>
            : <span><span className="font-bold">{ui.t("toast.created", { ticker: symbol })}</span> · {launchDate.format(created)}</span>}
          <MetricValue ui={ui} cell={metricCell(ui, row, "unitValue")} layout="inline" />
        </>,
      };
    })} />;
}

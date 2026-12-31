"use client";
import type { ReactNode } from "react";
import type { AssetRow } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import { assetRowKey, metricCell, rowAddress } from "../assetTable/cells";
import { MetricValue } from "../assetTable/MetricValue";
import type { Ui } from "../shell/context";
import { TokenAvatar } from "../ui/TokenAvatar";
import { NewsStrip } from "./NewsStrip";

const launchDate = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** Stays at the top on desktop. What sticks below it starts at `--fusion-top` (ui/baseCss.ts), its height there. */
const Pinned = ({ children }: { children: ReactNode }) => (
  <div data-fusion-ticker="" data-fusion-slides="ticker" className="bg-page lg:sticky lg:top-0 lg:z-30">
    {children}
  </div>
);

/** Portfolio news from the registered Fusion rows of the Discover snapshot, in server order.
 * Values are the rows' own observations; a missing value is left out. */
export function AssetTicker({ ui, data, open }: { ui: Ui; data: AssetDataValue; open?: (row: AssetRow) => void }) {
  const rows = data.ticker;
  // The strip keeps its height while rows load or fail, so nothing below it moves.
  if (!rows.length)
    return data.state.status === "ready" ? null : (
      <Pinned>
        <div aria-hidden="true" data-fusion-ticker-space="" className="h-[45px] border-b border-white/10 bg-black/40" />
      </Pinned>
    );
  return (
    <Pinned>
      <NewsStrip
        label={ui.t("table.ticker.label")}
        labels={{ updates: ui.t("news.updates") }}
        items={rows.map((row) => {
          const { symbol, createdAtMs } = row.metadata;
          const image = row.metadata.image.kind === "some" ? row.metadata.image.value : undefined;
          const created = row.execution.kind !== "fork" && createdAtMs.kind === "some" ? createdAtMs.value : undefined;
          const backing = metricCell(ui, row, "backing"),
            unit = metricCell(ui, row, "unitValue");
          return {
            key: assetRowKey(row),
            open: open ? () => open(row) : undefined,
            content: (
              <>
                <TokenAvatar seed={rowAddress(row)} symbol={symbol} src={image} size="xs" />
                {created === undefined ? (
                  <span>
                    <span className="font-bold">{symbol}</span>
                    {backing.kind === "value" ? (
                      <>
                        {" "}
                        · {ui.t("stat.backing")} <MetricValue ui={ui} cell={backing} layout="inline" />
                      </>
                    ) : null}
                  </span>
                ) : (
                  <span>
                    <span className="font-bold">{ui.t("toast.created", { ticker: symbol })}</span> ·{" "}
                    {launchDate.format(created)}
                  </span>
                )}
                {unit.kind === "value" ? <MetricValue ui={ui} cell={unit} layout="inline" /> : null}
              </>
            ),
          };
        })}
      />
    </Pinned>
  );
}

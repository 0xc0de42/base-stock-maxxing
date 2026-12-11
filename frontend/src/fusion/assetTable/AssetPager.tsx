"use client";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { ASSET_PAGE_SIZE } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { TOOL_BTN } from "../ui/tokens";

/** Snapshot page navigation. Pages come from the server buffer; earlier pages replay their own cursors. */
export function AssetPager({ ui, data, className }: { ui: Ui; data: AssetDataValue; className?: string }) {
  if (data.page.kind === "none" || data.snapshot.kind === "none") return null;
  const page = data.page.value, snapshot = data.snapshot.value;
  const from = page.index * ASSET_PAGE_SIZE + (page.rows.length ? 1 : 0), to = page.index * ASSET_PAGE_SIZE + page.rows.length;
  const blocked = data.state.status === "refreshing" || data.state.status === "retained-error";
  const extent = snapshot.total.kind === "some" ? ui.t("table.pager.total", { n: ui.f.int(snapshot.total.value) })
    : !data.canNext && snapshot.exhausted ? ui.t("table.pager.end") : ui.t("table.pager.unknownTotal");
  return (
    <nav aria-label={ui.t("table.pager.label")} className={cx("flex flex-wrap items-center justify-between gap-2", className)}>
      <p className="font-mono text-xs text-[#7C827C]">
        {ui.t("table.pager.rows", { from: ui.f.int(from), to: ui.f.int(to) })} · {extent}
      </p>
      <div className="flex items-center gap-2">
        <button type="button" onClick={data.previous} disabled={blocked || !data.canPrevious} className={TOOL_BTN}>
          <ChevronLeft aria-hidden="true" className="h-3.5 w-3.5" />
          {ui.t("table.pager.previous")}
        </button>
        <span aria-current="page" className="font-mono text-xs font-bold">{ui.t("table.pager.page", { n: page.index + 1 })}</span>
        <button type="button" onClick={data.next} disabled={blocked || !data.canNext} aria-busy={data.state.status === "navigating"} className={TOOL_BTN}>
          {ui.t("table.pager.next")}
          <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      </div>
    </nav>
  );
}

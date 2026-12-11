"use client";
import { ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import type { AssetDataValue } from "../assets/store";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { TEXT_WARNING, TOOL_BTN } from "../ui/tokens";

/** Accessible fallback at an edge of the infinite list. Observers load automatically; these controls cover
 * keyboard/assistive use, observer-less browsers and errors, which never retry on their own. */
export function AssetListEdge({ ui, data, edge, sentinel, className }: {
  ui: Ui; data: AssetDataValue; edge: "start" | "end";
  sentinel: (element: HTMLElement | null) => void; className?: string;
}) {
  const { state, snapshot } = data;
  const busy = state.status === "navigating" || state.status === "refreshing";
  if (edge === "start") {
    return (
      <div ref={sentinel} className={cx(!data.canLoadPrevious && "h-px", className)}>
        {data.canLoadPrevious ? (
          <button type="button" onClick={data.loadPrevious} disabled={busy} aria-busy={state.status === "navigating"} className={TOOL_BTN}>
            <ChevronUp aria-hidden="true" className="h-3.5 w-3.5" />
            {ui.t("table.list.loadEarlier", { n: ui.f.int(data.startRow) })}
          </button>
        ) : null}
      </div>
    );
  }
  if (snapshot.kind === "none") return <div ref={sentinel} className="h-px" />;
  const shown = data.pages.reduce((sum, page) => sum + page.rows.length, 0);
  const from = data.startRow + (shown ? 1 : 0), to = data.startRow + shown;
  const extent = snapshot.value.total.kind === "some" ? ui.t("table.pager.total", { n: ui.f.int(snapshot.value.total.value) })
    : !data.canLoadNext && snapshot.value.exhausted ? ui.t("table.pager.end") : ui.t("table.pager.unknownTotal");
  return (
    <nav ref={sentinel} aria-label={ui.t("table.list.label")} className={cx("flex flex-wrap items-center justify-between gap-2", className)}>
      <p className="font-mono text-xs text-[#7C827C]">
        {ui.t("table.pager.rows", { from: ui.f.int(from), to: ui.f.int(to) })} · {extent}
      </p>
      {state.status === "retained-error" ? (
        <button type="button" onClick={data.refresh} className={cx(TOOL_BTN, TEXT_WARNING)}>
          <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
          {ui.t("table.retry")}
        </button>
      ) : state.status === "navigating" ? (
        <p role="status" className="font-mono text-xs text-[#9BA19A]">{ui.t("table.list.loadingMore")}</p>
      ) : data.canLoadNext ? (
        <button type="button" onClick={data.loadNext} disabled={busy} className={TOOL_BTN}>
          {ui.t("table.list.loadMore")}
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </nav>
  );
}

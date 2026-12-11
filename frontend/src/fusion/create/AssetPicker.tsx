"use client";
import { useCallback, useRef, useState } from "react";
import { ArrowUpDown, Check, Layers, X } from "lucide-react";
import { Input } from "@/src/ui";
import { ASSET_PAGE_SIZE } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import { AssetDataStatus } from "../assetTable/AssetDataStatus";
import { AssetPager } from "../assetTable/AssetPager";
import { executionText } from "../assetTable/cells";
import { supportedSorts, type AssetSort } from "../assetTable/sorts";
import type { PickerScope } from "../catalog/selection";
import { type Address, type AssetInfo, low } from "../core";
import type { Ui } from "../shell/context";
import { ChipRow } from "../ui/ChipRow";
import { cx } from "../ui/classNames";
import { FilterRow } from "../ui/FilterRow";
import { SecNo } from "../ui/SectionTitle";
import { ACCENT_TEXT, TOOL_BTN } from "../ui/tokens";
import { useDismiss } from "../ui/useDismiss";
import { AssetPickerTable, type PickerTableRow } from "./AssetPickerTable";

/** Unified picker scopes. Trending is not offered: the server has no trending ranking, and All already
 * interleaves every source in discovery order. */
export const UNIFIED_PICK_SCOPES = ["all", "selected", "clanker", "bankr", "stocks", "fusion"] as const satisfies readonly PickerScope[];

const matches = (asset: AssetInfo, search: string) => {
  const term = search.trim().toLowerCase();
  return !term || asset.symbol.toLowerCase().includes(term) || (asset.name ?? "").toLowerCase().includes(term) || low(asset.address).includes(term);
};

/** L2 constituent picker on the unified load API. Pages, search and order are the server's; selection is local
 * and survives page, scope, search and refresh changes. */
export function AssetPicker({ ui, data, pickScope, setPickScope, query, setQuery, sort, setSort, selected, picks, max, attention, full, toggle, blocked }: {
  ui: Ui; data: AssetDataValue;
  pickScope: PickerScope; setPickScope: (scope: PickerScope) => void;
  query: string; setQuery: (query: string) => void;
  sort: AssetSort; setSort: (sort: AssetSort) => void;
  /** Selected records in pick order; they outlive page eviction and refresh. */
  selected: readonly AssetInfo[];
  picks: number; max: number; attention: boolean; full: boolean;
  toggle: (address: Address) => void; blocked: (address: Address) => string | undefined;
}) {
  const [menu, setMenu] = useState(false);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = useCallback(() => setMenu(false), []);
  useDismiss(toolbarRef, menu, closeMenu);
  const selectedKeys = new Set(selected.map(asset => low(asset.address)));
  const buffered = new Map(data.pages.flatMap(page => page.rows).map(row => [low(row.identity.address), row]));
  const page = data.page.kind === "some" ? data.page.value : undefined;
  const firstBuffered = buffered.values().next();
  const fork = firstBuffered.done ? undefined : executionText(ui, firstBuffered.value);
  const showingSelected = pickScope === "selected";
  const rows: PickerTableRow[] = showingSelected
    ? selected.filter(asset => matches(asset, query)).map(asset => {
      const row = buffered.get(low(asset.address));
      return row ? { kind: "row", row } : { kind: "retained", asset };
    })
    : (page?.rows ?? []).map(row => ({ kind: "row", row }));
  const loading = !showingSelected && data.state.status === "loading";
  const searching = query.trim().length > 0;
  const emptyLabel = ui.t(showingSelected ? "table.picker.noneSelected" : searching ? "table.picker.noMatch" : "table.picker.empty");
  const scopeLabel = (id: (typeof UNIFIED_PICK_SCOPES)[number]) => ui.t(`launch.pickScope.${id}`);

  return (
    <>
      <AssetDataStatus ui={ui} data={data} className="mb-3" />
      {pickScope === "stocks" && <p className="mb-3 text-xs text-[#9BA19A]">{ui.t("table.picker.stocksNote")}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex items-start gap-2">
          <h3 className="text-base font-bold leading-snug" title={ui.t("create.pickHint", { max })}>
            <SecNo n={2} />
            {ui.t("launch.sec.assets")}
            {attention ? <span aria-hidden="true" className="ml-2 inline-block h-2 w-2 translate-y-[-2px] bg-[#F0B90B]" /> : null}
          </h3>
        </div>
        <span className={cx("font-mono text-xs font-bold", full ? ACCENT_TEXT : "text-[#9BA19A]")}>{ui.t("launch.picked", { n: picks, max })}</span>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <div role="group" aria-label={ui.t("launch.sec.assets")} className="flex min-w-0 flex-wrap gap-1">
          {UNIFIED_PICK_SCOPES.map(id => (
            <button key={id} type="button" aria-pressed={pickScope === id} onClick={() => setPickScope(id)} className={TOOL_BTN}>
              {id === "all" ? <Layers aria-hidden="true" className="h-3.5 w-3.5" /> : <Check aria-hidden="true" className="h-3.5 w-3.5" />}
              {scopeLabel(id)}
              {id === "selected" ? <span className="font-bold">{picks}</span> : null}
            </button>
          ))}
        </div>
      </div>
      <div ref={toolbarRef} className="relative mt-2 flex flex-wrap items-center gap-2">
        <Input aria-label={ui.t("launch.searchLabel")} maxLength={64} autoComplete="off" value={query}
          placeholder={ui.t(showingSelected ? "table.search.selected" : "table.search.assets")}
          onChange={(event: { target: { value: string } }) => setQuery(event.target.value)}
          className="h-9 min-w-[180px] flex-1" />
        <button type="button" aria-haspopup="dialog" aria-expanded={menu} onClick={() => setMenu(!menu)} disabled={showingSelected} className={TOOL_BTN}>
          <ArrowUpDown aria-hidden="true" className="h-3.5 w-3.5" />
          {showingSelected ? ui.t("table.picker.selectionOrder") : ui.t(`table.sort.${sort}`)}
        </button>
        {menu ? (
          <div role="dialog" aria-label={ui.t("table.sort.label")}
            className="fixed inset-x-0 bottom-0 z-50 border-t-2 border-white/80 bg-[#0A0C0B] sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[360px] sm:border-2 sm:shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]">
            <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
              <span className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                <ArrowUpDown aria-hidden="true" className="h-4 w-4" />
                {ui.t("table.sort.label")}
              </span>
              <button type="button" aria-label={ui.t("common.close")} onClick={closeMenu} className="grid h-8 w-8 place-items-center text-[#9BA19A] hover:text-white">
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4">
              <FilterRow icon={ArrowUpDown} label={ui.t("table.sort.label")}>
                <ChipRow label={ui.t("table.sort.label")} value={sort} options={supportedSorts(data, sort)}
                  onChange={next => { setSort(next); closeMenu(); }} format={option => ui.t(`table.sort.${option}`)} />
              </FilterRow>
              <p className="text-xs text-[#9BA19A]">{ui.t("table.picker.orderNote")}</p>
            </div>
          </div>
        ) : null}
      </div>
      <AssetPickerTable ui={ui} rows={rows} firstIndex={!showingSelected && page ? page.index * ASSET_PAGE_SIZE : 0}
        label={ui.t(showingSelected ? "table.picker.selectedLabel" : "table.picker.label")}
        selected={selectedKeys} full={full} toggle={toggle} blocked={blocked} loading={loading} emptyLabel={emptyLabel} />
      {showingSelected ? (
        <p className="mt-2 text-xs leading-5 text-[#7C827C]">{ui.t("table.picker.selectedNote")}</p>
      ) : (
        <AssetPager ui={ui} data={data} className="mt-2" />
      )}
      <p className="mt-2 text-xs leading-5 text-[#7C827C]">{fork ? `${fork} · ` : ""}{ui.t("table.legend")}</p>
    </>
  );
}

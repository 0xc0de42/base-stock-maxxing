"use client";
import { useCallback, useMemo, useRef, useState } from "react";
import { ArrowUpDown, Layers, RefreshCw, X } from "lucide-react";
import { Input } from "@/src/ui";
import type { AssetRow, Option } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import { useSelectedAssets } from "../assets/useAssetData";
import type { AssetPickerCandidate, AssetViewQuery } from "../assets/views";
import { AssetDataStatus, assetErrorKey } from "../assetTable/AssetDataStatus";
import { pickerSorts, type AssetSort } from "../assetTable/sorts";
import { UNIFIED_PICK_SCOPES, type PickerScope } from "../catalog/selection";
import { type Address, type AssetInfo, low } from "../core";
import type { Ui } from "../shell/context";
import { ChipRow } from "../ui/ChipRow";
import { cx } from "../ui/classNames";
import { FilterRow } from "../ui/FilterRow";
import { SecNo } from "../ui/SectionTitle";
import { ACCENT_TEXT, TOOL_BTN } from "../ui/tokens";
import { useDismiss } from "../ui/useDismiss";
import { AssetPickerTable, type PickerTableRow } from "./AssetPickerTable";

const matches = (asset: AssetInfo, search: string) => {
  const term = search.trim().toLowerCase();
  return (
    !term ||
    asset.symbol.toLowerCase().includes(term) ||
    (asset.name ?? "").toLowerCase().includes(term) ||
    low(asset.address).includes(term)
  );
};

const hasRow = (asset: AssetInfo): asset is AssetPickerCandidate => "assetRow" in asset;

/** L2 constituent picker on the unified load API. Rows, search and order are the server's; selection is local
 * and survives scroll, scope, search and refresh changes. */
export function AssetPicker({
  ui,
  data,
  queryKey,
  lookupQuery,
  pickScope,
  setPickScope,
  query,
  setQuery,
  sort,
  setSort,
  selected,
  picks,
  max,
  attention,
  full,
  toggle,
  blocked,
  scopes = UNIFIED_PICK_SCOPES,
  title,
  counter,
}: {
  ui: Ui;
  data: AssetDataValue;
  /** Identity of the server query behind `data`; obsolete scroll geometry is discarded when it changes. */
  queryKey: string;
  /** Deployment query used to refresh Selected rows; the local draft stays authoritative. */
  lookupQuery: Option<AssetViewQuery>;
  pickScope: PickerScope;
  setPickScope: (scope: PickerScope) => void;
  query: string;
  setQuery: (query: string) => void;
  sort: AssetSort;
  setSort: (sort: AssetSort) => void;
  /** Selected records in pick order; they outlive page eviction and refresh. */
  selected: readonly AssetInfo[];
  picks: number;
  max: number;
  attention: boolean;
  full: boolean;
  toggle: (address: Address) => void;
  blocked: (address: Address) => string | undefined;
  /** Picker tabs; a launch preset may offer fewer than the general picker. */
  scopes?: readonly PickerScope[];
  title?: string;
  /** Heading counter when the launch counts more constituents than picked rows (e.g. a pinned token). */
  counter?: { n: number; max: number };
}) {
  const [menu, setMenu] = useState(false);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = useCallback(() => setMenu(false), []);
  useDismiss(toolbarRef, menu, closeMenu);
  const selectedKeys = new Set(selected.map((asset) => low(asset.address)));
  const retained = useMemo(() => data.pages.flatMap((page) => page.rows), [data.pages]);
  const showingSelected = pickScope === "selected";
  const trending = pickScope === "trending";
  const rows = useMemo<PickerTableRow[]>(() => retained.map((row) => ({ kind: "row", row })), [retained]);
  const searching = query.trim().length > 0;
  const emptyLabel = ui.t(searching ? "table.picker.noMatch" : "table.picker.empty");
  const tableProps = { ui, selected: selectedKeys, full, toggle, blocked };
  const scopeLabel = (id: PickerScope) => ui.t(`launch.pickScope.${id}`);

  return (
    <>
      {!showingSelected && <AssetDataStatus ui={ui} data={data} subject="assets" className="mb-3" />}
      {pickScope === "stocks" && <p className="mb-3 text-xs text-[#9BA19A]">{ui.t("table.picker.stocksNote")}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex items-start gap-2">
          <h3 className="text-base font-bold leading-snug" title={ui.t("create.pickHint", { max })}>
            <SecNo n={2} />
            {title ?? ui.t("launch.sec.assets")}
            {attention ? (
              <span aria-hidden="true" className="ml-2 inline-block h-2 w-2 translate-y-[-2px] bg-[#F0B90B]" />
            ) : null}
          </h3>
        </div>
        <span className={cx("font-mono text-xs font-bold", full ? ACCENT_TEXT : "text-[#9BA19A]")}>
          {ui.t("launch.picked", counter ?? { n: picks, max })}
        </span>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <div role="group" aria-label={title ?? ui.t("launch.sec.assets")} className="flex min-w-0 flex-wrap gap-1">
          {scopes.map((id) => (
            <button
              key={id}
              type="button"
              aria-pressed={pickScope === id}
              onClick={() => setPickScope(id)}
              className={TOOL_BTN}
            >
              {id === "all" ? <Layers aria-hidden="true" className="h-3.5 w-3.5" /> : null}
              {scopeLabel(id)}
              {id === "selected" ? <span className="font-bold">{picks}</span> : null}
            </button>
          ))}
        </div>
      </div>
      <div ref={toolbarRef} className="relative mt-2 flex flex-wrap items-center gap-2">
        <Input
          aria-label={ui.t("launch.searchLabel")}
          maxLength={64}
          autoComplete="off"
          value={query}
          placeholder={ui.t(showingSelected ? "table.search.selected" : "table.search.assets")}
          onChange={(event: { target: { value: string } }) => setQuery(event.target.value)}
          className="h-9 min-w-[180px] flex-1"
        />
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={menu}
          onClick={() => setMenu(!menu)}
          disabled={showingSelected || trending}
          title={trending ? ui.t("table.picker.trendingOrder") : undefined}
          className={TOOL_BTN}
        >
          <ArrowUpDown aria-hidden="true" className="h-3.5 w-3.5" />
          {showingSelected
            ? ui.t("table.picker.selectionOrder")
            : ui.t(`table.sort.${trending ? "provider-trending" : sort}`)}
        </button>
        {menu ? (
          <div
            role="dialog"
            aria-label={ui.t("table.sort.label")}
            className="fixed inset-x-0 bottom-0 z-50 border-t-2 border-white/80 bg-[#0A0C0B] sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[360px] sm:border-2 sm:shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
          >
            <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
              <span className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                <ArrowUpDown aria-hidden="true" className="h-4 w-4" />
                {ui.t("table.sort.label")}
              </span>
              <button
                type="button"
                aria-label={ui.t("common.close")}
                onClick={closeMenu}
                className="grid h-8 w-8 place-items-center text-[#9BA19A] hover:text-white"
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4">
              <FilterRow icon={ArrowUpDown} label={ui.t("table.sort.label")}>
                <ChipRow
                  label={ui.t("table.sort.label")}
                  value={sort}
                  options={pickerSorts(data, sort)}
                  onChange={(next) => {
                    setSort(next);
                    closeMenu();
                  }}
                  format={(option) => ui.t(`table.sort.${option}`)}
                />
              </FilterRow>
            </div>
          </div>
        ) : null}
      </div>
      {showingSelected ? (
        lookupQuery.kind === "some" ? (
          <SelectedTable
            {...tableProps}
            query={lookupQuery.value}
            draft={selected}
            search={query}
            retained={retained}
          />
        ) : (
          <AssetPickerTable
            {...tableProps}
            rows={localRows(selected, query, retained)}
            list={{ kind: "local" }}
            label={ui.t("table.picker.selectedLabel")}
            loading={false}
            emptyLabel={ui.t("table.picker.noneSelected")}
          />
        )
      ) : (
        <AssetPickerTable
          {...tableProps}
          rows={rows}
          list={{ kind: "infinite", data, resetKey: queryKey }}
          label={ui.t("table.picker.label")}
          loading={data.state.status === "loading"}
          emptyLabel={emptyLabel}
        />
      )}
      {trending && <p className="mt-2 text-xs leading-5 text-[#7C827C]">{ui.t("table.picker.trendingOrder")}</p>}
    </>
  );
}

/** Draft order and identities, with a current row where one is known (later entries win). */
function localRows(
  draft: readonly AssetInfo[],
  search: string,
  ...sources: ReadonlyArray<readonly AssetRow[]>
): PickerTableRow[] {
  const current = new Map(sources.flat().map((row) => [low(row.identity.address), row]));
  return draft
    .filter((asset) => matches(asset, search))
    .map((asset) => {
      const row = current.get(low(asset.address));
      return row ? { kind: "row", row } : { kind: "retained", asset };
    });
}

/** Selected scope: refreshes draft rows by identity. A failed or pending lookup never removes a choice. */
function SelectedTable({
  ui,
  query,
  draft,
  search,
  retained,
  selected,
  full,
  toggle,
  blocked,
}: {
  ui: Ui;
  query: AssetViewQuery;
  draft: readonly AssetInfo[];
  search: string;
  retained: readonly AssetRow[];
  selected: ReadonlySet<string>;
  full: boolean;
  toggle: (address: Address) => void;
  blocked: (address: Address) => string | undefined;
}) {
  const lookup = useSelectedAssets(query, draft);
  // Even a partial lookup can update individual rows without replacing the draft.
  const looked = lookup.selected.flatMap((asset) => (hasRow(asset) ? [asset.assetRow] : []));
  return (
    <>
      {lookup.status === "loading" && draft.length ? (
        <p role="status" className="mt-2 text-xs text-[#9BA19A]">
          {ui.t("table.picker.lookupLoading")}
        </p>
      ) : null}
      {lookup.status === "failed" || lookup.status === "partial" ? (
        <p role="alert" className="mt-2 text-xs text-[#F0B90B]">
          {ui.t("table.picker.lookupFailed", {
            error:
              lookup.status === "failed"
                ? ui.t(assetErrorKey(lookup.error))
                : lookup.degraded
                    .map(
                      ({ source, status }) => `${ui.t(`table.source.${source}`)} · ${ui.t(`table.health.${status}`)}`,
                    )
                    .join(", "),
          })}{" "}
          <button
            type="button"
            onClick={lookup.retry}
            className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-white"
          >
            <RefreshCw aria-hidden="true" className="h-3 w-3" />
            {ui.t("table.retry")}
          </button>
        </p>
      ) : null}
      <AssetPickerTable
        ui={ui}
        rows={localRows(lookup.selected, search, retained, looked)}
        list={{ kind: "local" }}
        label={ui.t("table.picker.selectedLabel")}
        selected={selected}
        full={full}
        toggle={toggle}
        blocked={blocked}
        loading={false}
        emptyLabel={ui.t("table.picker.noneSelected")}
      />
    </>
  );
}

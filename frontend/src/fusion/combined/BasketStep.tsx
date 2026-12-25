"use client";
import { useMemo, useState } from "react";
import { none, some } from "@fusion/catalog-contracts";
import type { AssetDataValue } from "../assets/store";
import { useAssetData } from "../assets/useAssetData";
import {
  assetCandidateRegistry,
  assetPickerQuery,
  type AssetDeploymentScope,
  type AssetViewQuery,
} from "../assets/views";
import { pickerDefaultSort, type AssetSort } from "../assetTable/sorts";
import { SEARCH_DELAY_MS, useDebouncedValue } from "../assetTable/useDebouncedValue";
import type { PickerScope } from "../catalog/selection";
import { type Address, type AssetInfo, low, shortAddress } from "../core";
import { AssetPicker } from "../create/AssetPicker";
import { FillSplit } from "../create/FillSplit";
import { formatTokenAmount } from "../live/units";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { Field } from "../ui/Field";
import { R_CTRL, SHADES } from "../ui/tokens";
import type { StockLabel } from "./draft";
import { IssueText } from "./IdentityStep";
import type { CombinedDraft, CombinedPolicy, DerivedLaunch, DraftIssue, StockEligibility } from "./types";
import { issuesFor, resolvedQuote, type QuoteView } from "./view";

/** Combined launches browse the curated stock list and the current selection only. */
export const COMBINED_PICK_SCOPES = ["stocks", "selected"] as const satisfies readonly PickerScope[];
type CombinedScope = (typeof COMBINED_PICK_SCOPES)[number];

export interface StockPicker {
  scope: CombinedScope;
  setScope: (scope: PickerScope) => void;
  query: string;
  setQuery: (query: string) => void;
  sort: AssetSort;
  setSort: (sort: AssetSort) => void;
  data: AssetDataValue;
  queryKey: string;
  lookupQuery: ReturnType<typeof lookup>;
}
const lookup = (deployment: AssetDeploymentScope) => {
  const query = assetPickerQuery(deployment, "stocks");
  return query.kind === "ok" ? some<AssetViewQuery>(query.value) : none<AssetViewQuery>();
};

/** Server-side Stocks rows for the picker; held by the wizard so returning to the step resumes them. */
export function useStockPicker(deployment: AssetDeploymentScope): StockPicker {
  const [scope, setScopeState] = useState<CombinedScope>("stocks");
  const [query, setQuery] = useState(""),
    [selectedQuery, setSelectedQuery] = useState("");
  const [sort, setSort] = useState<AssetSort>(() => pickerDefaultSort("stocks"));
  const search = useDebouncedValue(query.trim(), query.trim() ? SEARCH_DELAY_MS : 0);
  const assetQuery = assetPickerQuery(deployment, "stocks", search, sort);
  const data = useAssetData(assetQuery.kind === "ok" ? some(assetQuery.value) : none());
  return {
    scope,
    setScope: (next) => {
      if (next !== "stocks" && next !== "selected") return;
      if (next === "stocks" && scope !== next) setSort(pickerDefaultSort(next));
      setScopeState(next);
    },
    query: scope === "selected" ? selectedQuery : query,
    setQuery: scope === "selected" ? setSelectedQuery : setQuery,
    sort,
    setSort,
    data,
    queryKey: JSON.stringify(assetQuery.kind === "ok" ? assetQuery.value : "stocks"),
    lookupQuery: lookup(deployment),
  };
}

const labelAsset = (label: StockLabel): AssetInfo => ({
  address: label.address,
  symbol: label.symbol,
  name: label.name,
  nameKey: "",
  group: "stock",
  category: "stock",
  pool: null,
  sources: ["stocks"],
  ...(label.logoURI ? { logoURI: label.logoURI } : {}),
});

function EligibilityText({ ui, result }: { ui: Ui; result: StockEligibility | undefined }) {
  if (!result || result.status === "checking")
    return <span className="text-[#9BA19A]">{ui.t("combined.eligibility.checking")}</span>;
  if (result.status === "supported")
    return <span className="text-[#9BA19A]">{ui.t("combined.eligibility.supported")}</span>;
  return (
    <span className="text-[#F0B90B]">{result.retryable ? ui.t("combined.eligibility.retry") : result.reason}</span>
  );
}

function QuoteControl({
  ui,
  view,
  community,
  invalidated,
  onChoose,
}: {
  ui: Ui;
  view: QuoteView;
  community: string;
  invalidated: boolean;
  onChoose: (address: Address) => void;
}) {
  const note = (key: string, tone: "muted" | "warn" = "muted", params?: Record<string, string>) => (
    <p className={cx("mt-1 text-xs leading-5", tone === "warn" ? "text-[#F0B90B]" : "text-[#7C827C]")}>
      {ui.t(key, params)}
    </p>
  );
  return (
    <div id="launch-quote">
      <p className="text-xs text-[#9BA19A]">{ui.t("combined.quote.label")}</p>
      {view.kind === "empty" ? (
        note("combined.quote.empty")
      ) : view.kind === "checking" ? (
        <p role="status" className="mt-1 text-xs text-[#9BA19A]">
          {ui.t("combined.quote.checking")}
        </p>
      ) : view.kind === "none" ? (
        note("combined.quote.none", "warn")
      ) : view.kind === "fixed" ? (
        <>
          <p className="mt-1 font-mono text-sm font-bold">{view.token.symbol}</p>
          {note("combined.quote.fixed", "muted", { quote: view.token.symbol, community })}
        </>
      ) : (
        <>
          <select
            aria-label={ui.t("combined.quote.label")}
            value={view.selected.kind === "some" ? low(view.selected.value) : ""}
            onChange={(event: { target: { value: string } }) => {
              const token = view.candidates.find((item) => low(item.address) === event.target.value);
              if (token) onChoose(token.address);
            }}
            className={cx("mt-1 h-11 w-full border border-white/15 bg-black px-3 font-mono text-sm sm:w-64", R_CTRL)}
          >
            {view.selected.kind === "none" ? (
              <option value="">{ui.t("combined.quote.choosePlaceholder")}</option>
            ) : null}
            {view.candidates.map((token) => (
              <option key={token.address} value={low(token.address)}>
                {token.symbol}
              </option>
            ))}
          </select>
          {invalidated && view.selected.kind === "none"
            ? note("combined.quote.reselect", "warn")
            : note("combined.quote.choose", "muted", { community })}
        </>
      )}
    </div>
  );
}

export function BasketStep({
  ui,
  picker,
  draft,
  patch,
  labels,
  onToggle,
  policy,
  derived,
  eligibility,
  issues,
  quote,
  quoteInvalidated,
  onQuote,
  refreshEligibility,
}: {
  ui: Ui;
  picker: StockPicker;
  draft: CombinedDraft;
  patch: (next: Partial<CombinedDraft>) => void;
  labels: Readonly<Record<string, StockLabel>>;
  onToggle: (asset: AssetInfo) => void;
  policy: CombinedPolicy;
  derived: DerivedLaunch;
  eligibility: Readonly<Record<string, StockEligibility>>;
  issues: readonly DraftIssue[];
  quote: QuoteView;
  quoteInvalidated: boolean;
  onQuote: (address: Address) => void;
  refreshEligibility: () => void;
}) {
  const [locked, setLocked] = useState<ReadonlySet<string>>(() => new Set());
  const rows = useMemo(() => picker.data.pages.flatMap((page) => page.rows), [picker.data.pages]);
  const assets = useMemo(
    () =>
      assetCandidateRegistry(
        rows,
        Object.fromEntries(Object.entries(labels).map(([key, label]) => [key, labelAsset(label)])),
      ),
    [rows, labels],
  );
  const selected = draft.stocks.map(
    (stock) =>
      assets[low(stock.address)] ??
      labelAsset({ address: stock.address, symbol: shortAddress(stock.address), name: "" }),
  );
  const max = policy.stockCount.max;
  const full = draft.stocks.length >= max;
  const effectiveQuote = resolvedQuote(quote);
  const quoteAddress = effectiveQuote.kind === "some" ? effectiveQuote.value.address : undefined;
  const community = draft.symbol.trim() || "—";
  const retry = draft.stocks.some((stock) => {
    const result = eligibility[low(stock.address)];
    return result?.status === "unavailable" && result.retryable;
  });
  const fundingText =
    draft.funding.kind === "custom"
      ? draft.funding.text
      : formatTokenAmount(policy.funding.default.amount, policy.funding.default.decimals);
  const amount = (value: CombinedPolicy["funding"]["min"]) => formatTokenAmount(value.amount, value.decimals);

  return (
    <>
      <div id="launch-assets">
        <p className="mb-3 text-xs text-[#9BA19A]">{ui.t("combined.basket.note", { max })}</p>
        <AssetPicker
          ui={ui}
          data={picker.data}
          queryKey={picker.queryKey}
          lookupQuery={picker.lookupQuery}
          pickScope={picker.scope}
          setPickScope={picker.setScope}
          query={picker.query}
          setQuery={picker.setQuery}
          sort={picker.sort}
          setSort={picker.setSort}
          selected={selected}
          picks={draft.stocks.length}
          max={max}
          counter={{ n: draft.stocks.length + 1, max: max + 1 }}
          scopes={COMBINED_PICK_SCOPES}
          title={ui.t("combined.sec.basket")}
          attention={issuesFor(issues, "stocks").length > 0}
          full={full}
          toggle={(address) => {
            const asset = assets[low(address)];
            if (asset) onToggle(asset);
          }}
          blocked={(address) =>
            assets[low(address)] && assets[low(address)].category !== "stock"
              ? ui.t("combined.basket.stocksOnly")
              : undefined
          }
        />
        <IssueText issues={issuesFor(issues, "stocks")} />
      </div>
      <div id="launch-weights" className="mt-5 border-t border-white/[0.08] pt-4">
        <h3 className="text-base font-bold leading-snug">{ui.t("combined.composition")}</h3>
        <p className="mt-1 text-xs leading-5 text-[#9BA19A]">{ui.t("combined.composition.hint")}</p>
        <FillSplit
          ui={ui}
          mustFill
          pinned={{
            id: "community",
            label: community,
            swatch: "bg-white",
            bps: policy.communityAllocationBps,
            note: ui.t("combined.composition.community"),
          }}
          rows={draft.stocks.map((stock, i) => {
            const symbol = selected[i]?.symbol ?? shortAddress(stock.address);
            const isQuote = !!quoteAddress && low(quoteAddress) === low(stock.address);
            return {
              id: low(stock.address),
              swatch: SHADES[i % SHADES.length],
              name: symbol,
              label: (
                <span className="block">
                  <span>{symbol}</span>
                  <span className="block text-xs font-normal">
                    {isQuote ? <span className="text-[#D4D4D4]">{ui.t("combined.composition.quote")} · </span> : null}
                    <EligibilityText ui={ui} result={eligibility[low(stock.address)]} />
                  </span>
                </span>
              ),
            };
          })}
          values={draft.stocks.map((stock) => stock.weightBps)}
          onChange={(values) => patch({ stocks: draft.stocks.map((stock, i) => ({ ...stock, weightBps: values[i] })) })}
          fillerLabel={ui.t("combined.composition.unassigned")}
          fillerHint={ui.t("launch.weights.fillerHint")}
          locked={locked}
          onToggleLock={(id) =>
            setLocked((previous) => {
              const next = new Set(previous);
              if (!next.delete(id)) next.add(id);
              return next;
            })
          }
          onRemove={(id) => {
            const asset = selected.find((item) => low(item.address) === id);
            if (asset) onToggle(asset);
          }}
        />
        <IssueText issues={issuesFor(issues, "weights")} />
        {retry ? (
          <button type="button" onClick={refreshEligibility} className="mt-2 text-sm underline">
            {ui.t("combined.eligibility.refresh")}
          </button>
        ) : null}
      </div>
      <div className="mt-5 grid gap-5 border-t border-white/[0.08] pt-4 sm:grid-cols-2">
        <div>
          <QuoteControl ui={ui} view={quote} community={community} invalidated={quoteInvalidated} onChoose={onQuote} />
          <IssueText issues={issuesFor(issues, "quote")} />
        </div>
        <div id="launch-funding">
          <Field
            id="combined-funding"
            label={ui.t("combined.funding.label")}
            suffix={policy.funding.default.symbol}
            value={fundingText}
            hint={ui.t("combined.funding.hint", { min: amount(policy.funding.min), max: amount(policy.funding.max) })}
            onChange={(text) => patch({ funding: { kind: "custom", text } })}
          />
          {derived.funding.kind === "error" && !issuesFor(issues, "funding").length ? (
            <p className="mt-1 text-xs text-[#FF9AA6]">{derived.funding.error}</p>
          ) : null}
          <IssueText issues={issuesFor(issues, "funding")} />
        </div>
      </div>
    </>
  );
}

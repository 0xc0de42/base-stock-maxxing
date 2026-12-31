"use client";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUpDown, RefreshCw, Rocket, SlidersHorizontal, Star, X, Zap } from "lucide-react";
import { Input } from "@/src/ui";
import { none, some, type AssetRow } from "@fusion/catalog-contracts";
import { useAssetData } from "../assets/useAssetData";
import { assetViewQuery, type AssetDeploymentScope } from "../assets/views";
import { AssetDataStatus } from "../assetTable/AssetDataStatus";
import { AssetListEdge } from "../assetTable/AssetListEdge";
import {
  blockedText,
  creatorTitle,
  metricCell,
  rowAddress,
  rowDeploymentAddress,
  rowImage,
  typeSourceText,
} from "../assetTable/cells";
import { columnLabelKey, metricColumns } from "../assetTable/columns";
import { MetricValue } from "../assetTable/MetricValue";
import { DISCOVER_DEFAULT_SORT, discoverSorts, type AssetSort } from "../assetTable/sorts";
import { SEARCH_DELAY_MS, useDebouncedValue } from "../assetTable/useDebouncedValue";
import { useInfiniteRows, type RowViewport } from "../assetTable/useInfiniteRows";
import { type Address, DAY, low, same } from "../core";
import type { DiscoverContext } from "../shell/context";
import { ErrorBoundary } from "../shell/ErrorBoundary";
import { Button } from "../ui/Button";
import { ChipRow } from "../ui/ChipRow";
import { cx } from "../ui/classNames";
import { FilterRow } from "../ui/FilterRow";
import { Sticker } from "../ui/Sticker";
import { TokenAvatar } from "../ui/TokenAvatar";
import { ACCENT_TEXT, R_CTRL, SURFACE, TOOL_BTN } from "../ui/tokens";
import { useDismiss } from "../ui/useDismiss";
import type { ViewMode } from "../ui/viewMode";
import { QuickBuyMenu, ViewToggle } from "./MarketToolbar";
import { MarketCardDetail, MarketRowDetail } from "./MarketRowDetail";
import { useExpandedRow } from "./useExpandedRow";
import { useHoldings } from "./useHoldings";
import { QuickBuyReviewDialog, type QuickBuyReview } from "./QuickBuyReviewDialog";
import { QuickBuyReviewFailure } from "./QuickBuyReviewFailure";
import type { QuickBuySettings } from "./quickBuySettings";

/** Rank leads the row, then the asset, its figures and Quick Buy. */
const METRIC_COLUMNS = metricColumns("discover");
// The asset track keeps a symbol and its NEW sticker on one line, with the name beneath.
const TABLE_COLS = "lg:grid-cols-[28px_minmax(200px,320px)_128px_repeat(2,minmax(120px,1fr))]";
/** Column minimums plus gutters; narrower desktop widths scroll horizontally instead of overlapping. */
const TABLE_MIN = "lg:min-w-[680px]";
/** Space left above the section, as its `scroll-mt-4` does. The page's scroll padding comes on top of it. */
const SECTION_GAP = 16;
const WINDOW_VIEWPORT: RowViewport = { kind: "window" };

/** Brings the start of the market section back when the visitor had scrolled past it. */
export function scrollToStart(section: Element | null | undefined, from = window.scrollY): void {
  if (!section) return;
  const pinned = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
  const start = section.getBoundingClientRect().top + window.scrollY - SECTION_GAP - pinned;
  if (from > start) window.scrollTo({ top: start, behavior: "instant" });
}

/** H0 market list backed by the unified load API. Server order, search and paging are authoritative:
 * this view never re-sorts, merges or pads rows. */
export function MarketList({
  ctx,
  deployment,
  scope,
  favs,
  toggleFav,
  view,
  setView,
  qb,
  setQb,
  onLaunch,
}: {
  ctx: DiscoverContext;
  deployment: AssetDeploymentScope;
  scope: "all" | "favorites";
  favs: ReadonlySet<string>;
  toggleFav: (token: Address) => void;
  view: ViewMode;
  setView: (next: ViewMode) => void;
  qb: QuickBuySettings;
  setQb: (next: QuickBuySettings) => void;
  onLaunch: () => void;
}) {
  const { ui, wallet } = ctx;
  // Fee vault buys are signed only after this review; the transaction service owns the quote and its lifecycle.
  const review = ctx.quickBuy?.review;
  const [answered, setAnswered] = useState<QuickBuyReview>();
  const buyOrigin = useRef<HTMLButtonElement | null>(null);
  // Window scroll when the review opened; closing the review restores it so the list never jumps.
  const reviewScroll = useRef({ x: 0, y: 0 });
  const returnFocus = () => {
    const origin = buyOrigin.current;
    // Row feedback is a live region, so progress and errors are announced without scrolling to the row.
    if (origin?.isConnected) origin.focus({ preventScroll: true });
    window.scrollTo(reviewScroll.current.x, reviewScroll.current.y);
  };
  const answer = (next: QuickBuyReview, confirmed: boolean) => {
    setAnswered(next);
    if (confirmed) next.confirm();
    else next.cancel();
    requestAnimationFrame(returnFocus);
  };
  useEffect(() => {
    if (review) reviewScroll.current = { x: window.scrollX, y: window.scrollY };
    else setAnswered(undefined);
  }, [review]);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<AssetSort>(DISCOVER_DEFAULT_SORT);
  const settledSearch = useDebouncedValue(search.trim(), search.trim() ? SEARCH_DELAY_MS : 0);
  const query = assetViewQuery({ deployment, view: "discover", search: settledSearch, sources: ["fusion"], sort });
  const data = useAssetData(query.kind === "ok" ? some(query.value) : none());
  const expanded = useExpandedRow(view);
  const [menu, setMenu] = useState<"filter" | "qb" | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useDismiss(toolbarRef, menu !== null, closeMenu);

  const buffered = useMemo(() => data.pages.flatMap((item) => item.rows), [data.pages]);
  // Favorites are a wallet-local set the server cannot filter: show the starred rows already retained,
  // labelled as partial when some starred portfolios are outside them. They share All's query, so only
  // All reports and restores the scroll anchor.
  const rows = useMemo(
    () => (scope === "favorites" ? buffered.filter((row) => favs.has(low(row.identity.address))) : buffered),
    [scope, buffered, favs],
  );
  const rank = useMemo(
    () => new Map(buffered.map((row, i) => [row.identity.address, data.startRow + i + 1])),
    [buffered, data.startRow],
  );
  const keys = useMemo(() => rows.map((row) => row.identity.address), [rows]);
  const listRef = useRef<HTMLUListElement | null>(null);
  const loading = data.state.status === "loading" && data.snapshot.kind === "none";
  // New results start at the top of the list, even when the search was changed from far below. It waits for them: while
  // the list is empty the page is short, and the browser's own correction would undo any position set then. This runs
  // before the list's own effects, which may return to a place the visitor had already scrolled to in these results.
  const results = `${settledSearch}:${sort}:${view}`;
  const shown = useRef(results);
  const scrolled = useRef(0);
  useEffect(() => {
    const onScroll = () => {
      scrolled.current = window.scrollY;
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  /** Where the visitor was when the results changed. The short page moves the scroll position before they arrive. */
  const left = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (shown.current === results) return;
    left.current ??= scrolled.current;
    if (loading) return;
    scrollToStart(toolbarRef.current?.closest("section"), left.current);
    shown.current = results;
    left.current = undefined;
  }, [loading, results]);
  const geometry = useInfiniteRows({
    data,
    keys,
    viewport: WINDOW_VIEWPORT,
    listRef,
    stickyRef: toolbarRef,
    estimatePx: view === "list" ? 64 : 320,
    virtualize: view === "list",
    track: scope === "all",
    resetKey: `${JSON.stringify(query.kind === "ok" ? query.value : null)}:${scope}:${view}`,
  });
  const visible = rows.slice(geometry.start, geometry.end);
  const holdings = useHoldings(deployment, visible, expanded.open);
  const failed = data.state.status === "failed";
  const sorts = discoverSorts(data, sort);
  const activeFilters: Array<{ key: string; label: string; clear: () => void }> = [
    ...(settledSearch ? [{ key: "search", label: `“${settledSearch}”`, clear: () => setSearch("") }] : []),
    ...(sort !== DISCOVER_DEFAULT_SORT
      ? [{ key: "sort", label: ui.t(`table.sort.${sort}`), clear: () => setSort(DISCOVER_DEFAULT_SORT) }]
      : []),
  ];
  const clearAll = () => {
    setSearch("");
    setSort(DISCOVER_DEFAULT_SORT);
  };
  const nowMs = ctx.now * 1000;

  const buyBtn = (row: AssetRow, size: "row" | "card") => {
    const address = rowAddress(row),
      symbol = row.metadata.symbol,
      owner = rowDeploymentAddress(row),
      factory = owner.kind === "some" ? owner.value : undefined,
      blocked = blockedText(ui, row);
    const label = ui.t("qb.buyAria", { amount: qb.amount, ticker: symbol });
    // Unavailable rows and rows verified without funding cannot be bought; unverified rows are checked in review.
    const capability = row.capabilities;
    const unfundable = capability.status === "unavailable" || (capability.status === "verified" && !capability.funding);
    const supported = ctx.quickBuy?.supports(factory) ?? false;
    const title = !ctx.snap
      ? ui.t("load.connecting")
      : !ctx.quickBuy || !supported
        ? ui.t("table.qb.notConfigured")
        : blocked.kind === "some"
          ? blocked.value
          : label;
    return (
      <button
        type="button"
        data-fusion-qb={size === "card" ? "card" : ""}
        title={title}
        aria-label={label}
        disabled={!ctx.quickBuy || !supported || ctx.quickBuy.busy || unfundable}
        onClick={(event) => {
          event.stopPropagation();
          if (!ctx.quickBuy) {
            ctx.notify.warning(ui.t("err.poolUnavailable"));
            return;
          }
          buyOrigin.current = event.currentTarget;
          // The owning factory selects the transaction service; Quick Buy re-verifies wallet, network, market and route.
          ctx.quickBuy.buy({ token: address, factory, symbol, amount: qb.amount, slippage: qb.slippage });
        }}
        className={cx(
          "relative z-[3] flex cursor-pointer items-center gap-1 whitespace-nowrap border-2 font-mono font-black uppercase",
          !ctx.snap && "opacity-50",
          size === "row" ? "h-9 px-2 text-xs" : "h-10 w-full justify-center px-2 text-sm",
        )}
      >
        <Zap aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        {ui.t("qb.buy", { amount: qb.amount })}
      </button>
    );
  };
  const star = (row: AssetRow, place: string) => {
    const starred = favs.has(low(row.identity.address));
    return (
      <button
        type="button"
        data-fusion-star=""
        aria-pressed={starred}
        aria-label={ui.t(starred ? "discover.unstar" : "discover.star", { market: row.metadata.symbol })}
        onClick={() => toggleFav(rowAddress(row))}
        className={cx(
          "absolute z-[3] grid h-8 w-8 -translate-y-1/2 place-items-center",
          place,
          starred ? ACCENT_TEXT : "text-dim hover:text-white",
        )}
      >
        <Star aria-hidden="true" className={cx("h-4 w-4", starred && "fill-current")} />
      </button>
    );
  };
  const feedback = (row: AssetRow) => {
    const status = ctx.quickBuy?.feedback;
    return (
      status &&
      same(status.token, rowAddress(row)) &&
      (!status.account || (wallet.address && same(status.account, wallet.address))) && (
        <p
          role={status.error ? "alert" : "status"}
          className={cx(
            "relative z-[2] col-span-full break-words px-2 py-1 text-xs",
            status.error ? "text-red-300" : "text-neutral-300",
          )}
        >
          {status.message}
        </p>
      )
    );
  };
  /** Relative age on the wall clock; a creation time ahead of it (e.g. fork chain time) shows as a date instead. */
  const age = (row: AssetRow) => {
    if (row.metadata.createdAtMs.kind === "none") return undefined;
    const elapsed = nowMs - row.metadata.createdAtMs.value;
    return elapsed >= 0
      ? { text: ui.f.duration(elapsed / 1000), fresh: elapsed < 3 * DAY * 1000 }
      : {
          text: new Date(row.metadata.createdAtMs.value).toLocaleDateString(ui.zh ? "zh-CN" : "en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
            timeZone: "UTC",
          }),
          fresh: false,
        };
  };

  return (
    <>
      {/* Stays in view while the list scrolls. An open menu goes above the phone's bottom bar. */}
      <div
        ref={toolbarRef}
        data-fusion-marketbar=""
        className={cx(
          "sticky top-0 flex flex-wrap items-center gap-2 border-b border-white/[0.06] px-4 pb-3 max-sm:px-3 max-lg:pt-3 lg:top-[calc(var(--fusion-top,0px)+60px)]",
          menu ? "z-[60]" : "z-20",
          SURFACE,
        )}
      >
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={menu === "filter"}
          onClick={() => setMenu(menu === "filter" ? null : "filter")}
          className={TOOL_BTN}
        >
          <SlidersHorizontal aria-hidden="true" className="h-3.5 w-3.5" />
          <span className="max-sm:sr-only">{ui.t("discover.filters")}</span>
          {activeFilters.length ? (
            <span className="grid h-5 min-w-[20px] place-items-center bg-accent px-1 text-micro font-black text-ink">
              {activeFilters.length}
            </span>
          ) : null}
        </button>
        <ViewToggle ui={ui} view={view} onChange={setView} />
        <QuickBuyMenu
          ctx={ctx}
          qb={qb}
          setQb={setQb}
          open={!!ctx.snap && menu === "qb"}
          onToggle={() => setMenu(menu === "qb" ? null : "qb")}
        />
        <Input
          data-fusion-search=""
          aria-label={ui.t("table.search.label")}
          maxLength={64}
          placeholder={ui.t("table.search.markets")}
          autoComplete="off"
          value={search}
          onChange={(event: { target: { value: string } }) => setSearch(event.target.value)}
          className="order-first h-11 min-w-[180px] flex-1 max-sm:w-full max-sm:flex-none"
        />
        {menu === "filter" ? (
          <div
            role="dialog"
            aria-label={ui.t("discover.filters")}
            data-fusion-pop=""
            className="fixed inset-x-0 bottom-0 z-50 max-h-[85vh] overflow-y-auto border-t-2 border-white/80 bg-panel sm:absolute sm:inset-x-auto sm:bottom-auto sm:left-4 sm:top-full sm:mt-2 sm:w-[400px] sm:border-2 sm:shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
          >
            <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
              <span className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                <SlidersHorizontal aria-hidden="true" className="h-4 w-4" />
                {ui.t("discover.filters")}
              </span>
              <button
                type="button"
                aria-label={ui.t("common.close")}
                onClick={closeMenu}
                className="grid h-8 w-8 place-items-center text-muted hover:text-white"
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4 p-4">
              <FilterRow icon={ArrowUpDown} label={ui.t("table.sort.label")}>
                <ChipRow
                  label={ui.t("table.sort.label")}
                  value={sort}
                  options={sorts}
                  onChange={setSort}
                  format={(option) => ui.t(`table.sort.${option}`)}
                />
              </FilterRow>
            </div>
            <div className="sticky bottom-0 flex items-center gap-2 border-t border-white/10 bg-panel px-4 py-3">
              <Button data-fusion-btn="secondary" variant="outline" disabled={!activeFilters.length} onClick={clearAll}>
                <RefreshCw aria-hidden="true" className="h-4 w-4" />
                {ui.t("filter.reset")}
              </Button>
              <Button data-fusion-btn="primary" className="flex-1" onClick={closeMenu}>
                {ui.t("table.done")}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {activeFilters.length ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 px-4">
          {activeFilters.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={item.clear}
              className="flex h-7 items-center gap-1.5 border border-white/15 bg-white/[0.06] pl-2 pr-1.5 font-mono text-micro uppercase hover:border-white/30"
            >
              {item.label}
              <X aria-hidden="true" className="h-3 w-3" />
              <span className="sr-only">{ui.t("filter.remove")}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={clearAll}
            className="px-1 font-mono text-micro uppercase text-muted underline hover:text-white"
          >
            {ui.t("filter.clearAll")}
          </button>
        </div>
      ) : null}

      <AssetDataStatus ui={ui} data={data} subject="markets" className="px-4 pt-3" />
      {scope === "favorites" && favs.size > rows.length && !loading ? (
        <p className="px-4 pb-2 text-xs text-muted">
          {ui.t("table.favorites.partial", { found: rows.length, total: favs.size })}
        </p>
      ) : null}

      <div className={view === "list" ? "lg:overflow-x-auto" : undefined}>
        <div className={view === "list" ? TABLE_MIN : undefined}>
          {view === "list" && !failed ? (
            <div
              className={cx(
                "hidden items-end gap-2 border-b border-white/[0.06] py-2 pl-11 pr-4 text-micro font-semibold uppercase leading-tight tracking-wide text-dim lg:grid",
                TABLE_COLS,
              )}
            >
              <span>#</span>
              <span>{ui.t(columnLabelKey("asset"))}</span>
              <span>{ui.t("qb.label")}</span>
              {METRIC_COLUMNS.map((column) => (
                <span key={column} className="text-right">
                  {ui.t(columnLabelKey(column))}
                </span>
              ))}
            </div>
          ) : null}
          {loading ? (
            // The minimum height keeps the page from collapsing while a new search or order loads.
            <ul
              aria-busy="true"
              aria-label={ui.t("table.status.loading")}
              className={
                view === "grid"
                  ? "grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
                  : "mt-2 min-h-[340px] divide-y divide-white/[0.06] pb-1 lg:mt-0"
              }
            >
              {Array.from({ length: view === "grid" ? 5 : 4 }, (_, i) => (
                <li
                  key={i}
                  className={
                    view === "grid" ? "border border-white/10" : "flex min-h-[84px] items-center gap-3 py-3 pl-11 pr-4"
                  }
                >
                  {view === "grid" ? (
                    <>
                      <span className="block aspect-square w-full animate-pulse bg-white/[0.06]" />
                      <span className="block space-y-2 p-3">
                        <span className="block h-3 w-1/2 animate-pulse bg-white/10" />
                        <span className="block h-3 w-3/4 animate-pulse bg-white/[0.06]" />
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="h-10 w-10 shrink-0 animate-pulse bg-white/10" />
                      <span className="flex-1 space-y-2">
                        <span className="block h-3 w-32 animate-pulse bg-white/10" />
                        <span className="block h-3 w-48 animate-pulse bg-white/[0.06]" />
                      </span>
                      <span className="h-3 w-16 animate-pulse bg-white/10" />
                    </>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          {!loading && !failed && rows.length === 0 ? (
            scope === "favorites" || activeFilters.length ? (
              <div className="flex flex-col items-start gap-3 px-4 py-6">
                <p className="text-sm text-muted">
                  {ui.t(
                    scope === "favorites"
                      ? favs.size
                        ? "table.favorites.noneLoaded"
                        : "discover.noFavs"
                      : "table.discover.noMatch",
                  )}
                </p>
                {activeFilters.length ? (
                  <Button data-fusion-btn="secondary" variant="outline" onClick={clearAll}>
                    {ui.t("filter.clearAll")}
                  </Button>
                ) : null}
              </div>
            ) : data.state.status === "ready" ? (
              <div
                data-fusion-empty=""
                className="m-4 flex flex-col items-start gap-4 border-2 border-dashed border-white/15 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6"
              >
                <div className="flex items-start gap-3">
                  <Rocket aria-hidden="true" className={cx("mt-0.5 h-6 w-6 shrink-0", ACCENT_TEXT)} />
                  <div>
                    <h3 className="text-lg font-black leading-tight">{ui.t("discover.emptyTitle")}</h3>
                    <p className="mt-1 max-w-[46ch] text-sm leading-6 text-muted">{ui.t("discover.emptyBody")}</p>
                  </div>
                </div>
                <Button
                  data-fusion-btn="primary"
                  size="lg"
                  disabled={!ctx.snap}
                  onClick={onLaunch}
                  className="w-full shrink-0 sm:w-auto"
                >
                  <Rocket aria-hidden="true" className="h-4 w-4" />
                  {ui.t("hero.launch")}
                </Button>
              </div>
            ) : null
          ) : null}
          {!loading && rows.length ? (
            <AssetListEdge ui={ui} data={data} edge="start" sentinel={geometry.topSentinel} />
          ) : null}
          <ul
            ref={listRef}
            {...expanded.listeners}
            hidden={loading}
            aria-busy={data.state.status === "navigating" || data.state.status === "refreshing"}
            className={cx(
              "[overflow-anchor:none]",
              view === "grid"
                ? "grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
                : "mt-2 divide-y divide-white/[0.06] pb-1 lg:mt-0",
            )}
          >
            {geometry.padTop ? <li aria-hidden="true" style={{ height: geometry.padTop, border: 0 }} /> : null}
            {visible.map((row) => {
              const address = rowAddress(row),
                symbol = row.metadata.symbol,
                name = row.metadata.name;
              const image = rowImage(row),
                src = image.kind === "some" ? image.value : undefined,
                position = rank.get(row.identity.address) ?? 0;
              const creator = creatorTitle(ui, row),
                creatorText = creator.kind === "some" ? creator.value : undefined;
              const unit = metricCell(ui, row, "unitValue"),
                backing = metricCell(ui, row, "backing");
              const type = typeSourceText(ui, row),
                created = age(row);
              const open = () => ctx.open?.(address, row.identity);
              const backingText = backing.kind === "value" ? backing.text : "—";
              const tags = <>{created?.fresh ? <Sticker tone="new">{ui.t("discover.new")}</Sticker> : null}</>;
              const isOpen = expanded.open === row.identity.address,
                isClosing = !isOpen && expanded.closing === row.identity.address;
              if (view === "grid") {
                return (
                  <li
                    key={row.identity.address}
                    data-row-key={row.identity.address}
                    title={creatorText}
                    className={cx("group relative scroll-mb-64 scroll-mt-32", isOpen ? "z-[11]" : isClosing && "z-10")}
                  >
                    {/* The card itself grows, inside its place in the grid, so no other card moves. */}
                    <div data-fusion-card={isOpen ? "open" : isClosing ? "closing" : ""} className="relative">
                      <button
                        type="button"
                        disabled={!ctx.snap}
                        onClick={open}
                        className={cx(
                          "flex w-full flex-col overflow-hidden border border-white/10 text-left transition-colors hover:bg-white/[0.03]",
                          R_CTRL,
                        )}
                      >
                        <TokenAvatar seed={address} symbol={symbol} src={src} size="lg" />
                        <span className="flex w-full flex-1 flex-col gap-1.5 p-3">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-black">{symbol}</span>
                            {tags}
                          </span>
                          <span className="block truncate text-xs text-muted">{name}</span>
                          <MetricValue ui={ui} cell={unit} className="text-xs font-bold" />
                          <span className="flex items-baseline justify-between gap-2 whitespace-nowrap font-mono text-micro text-dim">
                            <span title={backing.title}>{ui.t("discover.metaShort", { vault: backingText })}</span>
                            <span className="max-sm:hidden">{created?.text ?? ""}</span>
                          </span>
                        </span>
                      </button>
                      {star(row, "right-2 top-6")}
                      <div className="pointer-events-none absolute inset-x-0 top-0 flex aspect-square items-end p-3">
                        <div className="pointer-events-auto w-full">{buyBtn(row, "card")}</div>
                      </div>
                      {feedback(row)}
                      {isOpen || isClosing ? (
                        <div
                          data-fusion-card-more=""
                          className={cx("absolute inset-x-0 top-full border border-t-0", SURFACE)}
                        >
                          <MarketCardDetail ui={ui} row={row} assets={holdings} closing={isClosing} />
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              }
              return (
                <li
                  key={row.identity.address}
                  data-row-key={row.identity.address}
                  className={cx(
                    "group relative grid grid-cols-[minmax(0,1fr)_auto] items-center scroll-mt-32 gap-3 py-3 pl-11 pr-4 transition-colors hover:bg-white/[0.03] lg:scroll-mb-24 lg:gap-x-2 lg:gap-y-0",
                    TABLE_COLS,
                  )}
                >
                  <button
                    type="button"
                    disabled={!ctx.snap}
                    onClick={open}
                    title={creatorText}
                    aria-label={ui.t("discover.open", { market: symbol })}
                    className="absolute inset-0 z-[1]"
                  />
                  <span
                    className={cx(
                      "hidden font-mono text-xs font-bold lg:block",
                      position <= 3 ? undefined : "text-dim",
                    )}
                  >
                    {position}
                  </span>
                  <span className="flex min-w-0 items-center gap-3">
                    <TokenAvatar seed={address} symbol={symbol} src={src} size="sm" />
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5 overflow-hidden whitespace-nowrap lg:flex-wrap">
                        <span className="text-base font-bold">{symbol}</span>
                        {tags}
                        {created ? (
                          <span className="hidden font-mono text-micro text-dim sm:inline">{created.text}</span>
                        ) : null}
                      </span>
                      <span className="block truncate text-xs text-muted">{name}</span>
                      <span className="sr-only">{type}</span>
                      <span title={backing.title} className="mt-0.5 block font-mono text-micro text-dim lg:hidden">
                        {ui.t("discover.metaShort", { vault: backingText })}
                      </span>
                    </span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1.5 lg:hidden">
                    <MetricValue ui={ui} cell={unit} className="text-right text-sm font-semibold leading-tight" />
                    {buyBtn(row, "row")}
                  </span>
                  <span className="hidden lg:flex">{buyBtn(row, "row")}</span>
                  {METRIC_COLUMNS.map((column) => (
                    <MetricValue
                      key={column}
                      ui={ui}
                      cell={
                        column === "unitValue" ? unit : column === "backing" ? backing : metricCell(ui, row, column)
                      }
                      className={cx(
                        "hidden text-right text-base lg:block",
                        (column === "unitValue" || column === "backing") && "font-semibold",
                      )}
                    />
                  ))}
                  {/* Level with the first line of the row, whether or not its details are open. */}
                  {star(row, "left-2 top-1/2 lg:top-[33px]")}
                  {isOpen || isClosing ? (
                    <div className="hidden lg:col-start-2 lg:col-end-[-1] lg:block">
                      <MarketRowDetail ui={ui} row={row} assets={holdings} closing={isClosing} />
                    </div>
                  ) : null}
                  {feedback(row)}
                </li>
              );
            })}
            {geometry.padBottom ? <li aria-hidden="true" style={{ height: geometry.padBottom, border: 0 }} /> : null}
          </ul>
        </div>
      </div>
      {!loading ? (
        <AssetListEdge
          ui={ui}
          data={data}
          edge="end"
          sentinel={geometry.bottomSentinel}
          className="border-t border-white/[0.06] px-4 py-3"
        />
      ) : null}
      {review && review !== answered ? (
        <ErrorBoundary
          section="quick-buy-review"
          resetKey={review}
          fallback={(retry) => <QuickBuyReviewFailure ui={ui} onRetry={retry} onCancel={() => answer(review, false)} />}
        >
          <QuickBuyReviewDialog
            ui={ui}
            review={review}
            onConfirm={() => answer(review, true)}
            onCancel={() => answer(review, false)}
          />
        </ErrorBoundary>
      ) : null}
    </>
  );
}

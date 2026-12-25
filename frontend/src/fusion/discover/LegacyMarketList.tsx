"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Clock,
  Landmark,
  RefreshCw,
  Rocket,
  SlidersHorizontal,
  Star,
  X,
  Zap,
} from "lucide-react";
import { BASE_CHAIN_ID, CLANKER_TOKEN_PAGE_URL } from "../../config/constants";
import { type Address, DAY, low, same } from "../core";
import { isFeeVault, needsFeeReview } from "../index/vaultFees";
import { h0Rows, marketMark, type H0Token } from "../live/h0";
import { usePortfolioImages } from "../live/usePortfolioImages";
import { usePortfolioStats } from "../live/usePortfolioStats";
import type { Ctx } from "../shell/context";
import { toneText } from "../shell/format";
import { indexName } from "../shell/labels";
import { Button } from "../ui/Button";
import { ChipRow } from "../ui/ChipRow";
import { cx } from "../ui/classNames";
import { FilterRow } from "../ui/FilterRow";
import { Sticker } from "../ui/Sticker";
import { TokenAvatar } from "../ui/TokenAvatar";
import { ACCENT_TEXT, R_CTRL, TOOL_BTN } from "../ui/tokens";
import { useDismiss } from "../ui/useDismiss";
import type { ViewMode } from "../ui/viewMode";
import { QuickBuyMenu, ViewToggle } from "./MarketToolbar";
import { type MarketColumn, type MarketSort, sortMarketRows } from "./marketSort";
import { backingText, perTokenHeading, perTokenValue } from "./marketValue";
import type { QuickBuySettings } from "./quickBuySettings";
import { Sparkline } from "./Sparkline";

interface MarketFilters {
  age: "any" | "1d" | "7d" | "30d";
  minVault: number;
}

const NO_FILTERS: MarketFilters = { age: "any", minVault: 0 };

const MARKETS_PAGE = 20;

const TABLE_COLS = "lg:grid-cols-[28px_minmax(0,2.2fr)_144px_repeat(7,minmax(0,1fr))]";

/** Rollback path (`NEXT_PUBLIC_UNIFIED_ASSET_DATA=false` or no configured deployment): the pre-3.1 market list,
 * aggregated and sorted in the browser. Retire with the frontend aggregators once the unified list is verified. */
export function LegacyMarketList({
  ctx,
  scope,
  favs,
  toggleFav,
  view,
  setView,
  qb,
  setQb,
  onLaunch,
}: {
  ctx: Ctx;
  scope: "all" | "favorites";
  favs: ReadonlySet<string>;
  toggleFav: (token: Address) => void;
  view: ViewMode;
  setView: (next: ViewMode) => void;
  qb: QuickBuySettings;
  setQb: (next: QuickBuySettings) => void;
  onLaunch: () => void;
}) {
  const { ui, snap, wallet } = ctx;
  // Fee vault shares are bought from the vault page. A list that also holds native portfolios keeps Quick Buy for those.
  const quickBuyOff = isFeeVault(ctx.indexClient) && !ctx.liveBackend;
  const now = snap.live?.block.timestamp ?? ctx.now;
  // null keeps the trending feed's own order.
  const [sort, setSort] = useState<MarketSort | null>(null);
  const [visible, setVisible] = useState(50);
  const [filters, setFilters] = useState<MarketFilters>(NO_FILTERS);
  const [menu, setMenu] = useState<"filter" | "qb" | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useDismiss(toolbarRef, menu !== null, closeMenu);
  const stats = usePortfolioStats(
    ctx.liveBackend,
    snap.live,
    ctx.quickBuy?.lastFill,
    scope === "favorites" ? [...favs] : [],
  );
  const sentinel = useRef<HTMLLIElement | null>(null);

  const rows = h0Rows(snap.live, [], stats, usePortfolioImages(snap.live));
  const ageLimit = { any: 0, "1d": DAY, "7d": 7 * DAY, "30d": 30 * DAY }[filters.age];
  const passes = (row: (typeof rows)[number]) => {
    const { index } = row;
    if (ageLimit && !(index.launchedAt > 0 && now - index.launchedAt < ageLimit)) return false;
    if (filters.minVault) {
      const value = row.market && snap.live ? marketMark(snap.live, row.market)?.backingQuote : undefined;
      if (value === undefined || value < BigInt(filters.minVault) * 10n ** BigInt(snap.live!.quote.decimals))
        return false;
    }
    return true;
  };
  const scoped = rows.filter((row) => scope !== "favorites" || favs.has(low(row.index.token)));
  const filtered = scoped.filter(passes);
  const sorted = sort ? sortMarketRows(filtered, sort, snap.live) : filtered;
  // Numbers start high→low, names A→Z; a third click restores the trending order.
  const cycleSort = (key: MarketColumn) =>
    setSort((prev) => {
      const first = key === "market" ? "asc" : "desc";
      if (prev?.key !== key) return { key, dir: first };
      return prev.dir === first ? { key, dir: first === "asc" ? "desc" : "asc" } : null;
    });
  const activeFilters: Array<{ key: string; label: string; clear: () => void }> = [
    ...(filters.age !== "any"
      ? [
          {
            key: "age",
            label: ui.t(`filter.age.${filters.age}`),
            clear: () => setFilters({ ...filters, age: "any" as const }),
          },
        ]
      : []),
    ...(filters.minVault
      ? [
          {
            key: "vault",
            label: `${ui.f.big(filters.minVault)} ${snap.live?.quote.symbol ?? "quote"}+ backing`,
            clear: () => setFilters({ ...filters, minVault: 0 }),
          },
        ]
      : []),
  ];

  const filterKey = JSON.stringify(filters);
  const favoriteCount = rows.filter((row) => favs.has(low(row.index.token))).length;
  const openToken = (token: Address) =>
    window.open(`${CLANKER_TOKEN_PAGE_URL}${token}`, "_blank", "noopener,noreferrer");
  const owningFactory = (token: Address) => {
    const market = snap.live?.markets.find((row) => same(row.token.address, token));
    return market && (market.factory ?? snap.live?.deployments?.[market.venue]?.factory ?? snap.live?.factory);
  };
  const buyBtn = (index: H0Token, size: "row" | "card") => {
    if (quickBuyOff || needsFeeReview(ctx.indexClient, owningFactory(index.token))) return null;
    const label = ui.t("qb.buyAria", { amount: qb.amount, ticker: index.symbol });
    const title = !ctx.quickBuy
      ? ui.t("table.qb.notConfigured")
      : stats[low(index.token)]?.missingContract
        ? ui.t("discover.noTokenCode")
        : label;
    return (
      <button
        type="button"
        data-fusion-qb=""
        title={title}
        aria-label={label}
        disabled={!ctx.quickBuy || ctx.quickBuy?.busy || stats[low(index.token)]?.missingContract}
        onClick={(event) => {
          event.stopPropagation();
          if (!ctx.quickBuy) {
            ctx.notify.warning(ui.t("err.poolUnavailable"));
            return;
          }
          ctx.quickBuy.buy({
            token: index.token,
            factory: owningFactory(index.token),
            symbol: index.symbol,
            amount: qb.amount,
            slippage: qb.slippage,
          });
        }}
        className={cx(
          "relative z-[3] flex cursor-pointer items-center gap-1 whitespace-nowrap border-2 font-mono font-black uppercase",
          size === "row" ? "h-9 px-2 text-xs" : "h-10 w-full justify-center px-2 text-sm",
        )}
      >
        <Zap aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        {ui.t("qb.buy", { amount: qb.amount })}
      </button>
    );
  };
  useEffect(() => setVisible(50), [scope, sort, filterKey]);
  const more = sorted.length > visible;
  useEffect(() => {
    if (!more) return;
    const near = () => {
      const el = sentinel.current;
      return !!el && el.getBoundingClientRect().top < window.innerHeight + 600;
    };
    const grow = () => {
      if (near()) setVisible((v) => Math.min(v + 50, Math.max(50, sorted.length)));
    };
    // document root = this frame's own viewport, so it also works when embedded in a cross-origin iframe.
    let io: IntersectionObserver | null = null;
    if (sentinel.current && typeof IntersectionObserver !== "undefined") {
      try {
        io = new IntersectionObserver(
          (entries) => {
            if (entries.some((entry) => entry.isIntersecting))
              setVisible((v) => Math.min(v + 50, Math.max(50, sorted.length)));
          },
          { root: document, rootMargin: "600px 0px" },
        );
      } catch {
        io = null;
      }
      io?.observe(sentinel.current);
    }
    window.addEventListener("scroll", grow, { passive: true });
    window.addEventListener("resize", grow);
    grow();
    return () => {
      io?.disconnect();
      window.removeEventListener("scroll", grow);
      window.removeEventListener("resize", grow);
    };
  }, [visible, more, sorted.length]);
  const hot = new Set(
    rows
      .filter((row) => (row.volume ?? 0) > 0)
      .sort((a, z) => (z.volume ?? 0) - (a.volume ?? 0))
      .slice(0, 2)
      .map((row) => row.index.token),
  );
  const colHead = (key: MarketColumn, label: string, right = true) => {
    const active = sort?.key === key;
    const Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
    return (
      <button
        type="button"
        onClick={() => cycleSort(key)}
        aria-label={`${label}${active ? ` · ${sort.dir === "asc" ? "↑" : "↓"}` : ""}`}
        aria-pressed={active}
        className={cx(
          "flex items-center gap-1 uppercase tracking-wide hover:text-white",
          right ? "justify-end text-right" : "text-left",
          active && "text-white",
        )}
      >
        {label}
        <Icon aria-hidden="true" className={cx("h-3 w-3 shrink-0", !active && "opacity-40")} />
      </button>
    );
  };
  const star = (index: H0Token, place: string) => (
    <button
      type="button"
      data-fusion-star=""
      aria-pressed={favs.has(low(index.token))}
      aria-label={ui.t(favs.has(low(index.token)) ? "discover.unstar" : "discover.star", { market: index.symbol })}
      onClick={() => toggleFav(index.token)}
      className={cx(
        "absolute z-[3] grid h-8 w-8 -translate-y-1/2 place-items-center",
        place,
        favs.has(low(index.token)) ? ACCENT_TEXT : "text-[#7C827C] hover:text-white",
      )}
    >
      <Star aria-hidden="true" className={cx("h-4 w-4", favs.has(low(index.token)) && "fill-current")} />
    </button>
  );
  return (
    <>
      <div ref={toolbarRef} className="relative mt-3 flex flex-wrap items-center gap-2 px-4">
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={menu === "filter"}
          onClick={() => setMenu(menu === "filter" ? null : "filter")}
          className={TOOL_BTN}
        >
          <SlidersHorizontal aria-hidden="true" className="h-3.5 w-3.5" />
          {ui.t("discover.filters")}
          {activeFilters.length ? (
            <span className="grid h-5 min-w-[20px] place-items-center bg-[var(--fusion-accent,#D0FF00)] px-1 text-[11px] font-black text-[#070808]">
              {activeFilters.length}
            </span>
          ) : null}
        </button>
        <ViewToggle ui={ui} view={view} onChange={setView} />
        {quickBuyOff ? null : (
          <QuickBuyMenu
            ctx={ctx}
            qb={qb}
            setQb={setQb}
            open={menu === "qb"}
            onToggle={() => setMenu(menu === "qb" ? null : "qb")}
          />
        )}
        {menu === "filter" ? (
          <div
            role="dialog"
            aria-label={ui.t("discover.filters")}
            data-fusion-pop=""
            className="fixed inset-x-0 bottom-0 z-50 max-h-[85vh] overflow-y-auto border-t-2 border-white/80 bg-[#0A0C0B] sm:absolute sm:inset-x-auto sm:bottom-auto sm:left-4 sm:top-full sm:mt-2 sm:w-[400px] sm:border-2 sm:shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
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
                className="grid h-8 w-8 place-items-center text-[#9BA19A] hover:text-white"
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4 p-4">
              <FilterRow icon={Clock} label={ui.t("filter.age")}>
                <ChipRow
                  label={ui.t("filter.age")}
                  value={filters.age}
                  options={["any", "1d", "7d", "30d"] as MarketFilters["age"][]}
                  onChange={(age) => setFilters({ ...filters, age })}
                  format={(a) => ui.t(`filter.age.${a}`)}
                />
              </FilterRow>
              <FilterRow icon={Landmark} label={`${ui.t("filter.minVault")} (${snap.live?.quote.symbol ?? "quote"})`}>
                <ChipRow
                  label={ui.t("filter.minVault")}
                  value={filters.minVault}
                  options={[0, 1_000, 10_000, 50_000]}
                  onChange={(minVault) => setFilters({ ...filters, minVault })}
                  format={(n) => (n ? `${ui.f.big(n)} ${snap.live?.quote.symbol ?? "quote"}+` : ui.t("filter.any"))}
                />
              </FilterRow>
            </div>
            <div className="sticky bottom-0 flex items-center gap-2 border-t border-white/10 bg-[#0A0C0B] px-4 py-3">
              <Button
                data-fusion-btn="secondary"
                variant="outline"
                disabled={!activeFilters.length}
                onClick={() => setFilters(NO_FILTERS)}
              >
                <RefreshCw aria-hidden="true" className="h-4 w-4" />
                {ui.t("filter.reset")}
              </Button>
              <Button data-fusion-btn="primary" className="flex-1" onClick={closeMenu}>
                {ui.t("filter.show", { n: ui.f.int(sorted.length) })}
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
              className="flex h-7 items-center gap-1.5 border border-white/15 bg-white/[0.06] pl-2 pr-1.5 font-mono text-[11px] uppercase hover:border-white/30"
            >
              {item.label}
              <X aria-hidden="true" className="h-3 w-3" />
              <span className="sr-only">{ui.t("filter.remove")}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => setFilters(NO_FILTERS)}
            className="px-1 font-mono text-[11px] uppercase text-[#9BA19A] underline hover:text-white"
          >
            {ui.t("filter.clearAll")}
          </button>
        </div>
      ) : null}

      {view === "list" ? (
        <div
          className={cx(
            "mt-3 hidden items-end gap-3 border-y border-white/[0.06] py-2 pl-11 pr-4 text-[11px] font-semibold uppercase tracking-wide text-[#7C827C] lg:grid",
            TABLE_COLS,
          )}
        >
          <span>#</span>
          {colHead("market", ui.t("discover.col.market"), false)}
          <span>{ui.t("qb.label")}</span>
          {colHead("price", ui.t(perTokenHeading(sorted)))}
          {colHead("change", ui.t("discover.col.change"))}
          {colHead("mcap", ui.t("discover.col.mcap"))}
          {colHead("vault", ui.t("discover.col.vault"))}
          {colHead("growth", ui.t("discover.col.growth"))}
          {colHead("volume", ui.t("discover.col.volume"))}
          {colHead("holders", ui.t("discover.col.holders"))}
        </div>
      ) : null}
      {sorted.length === 0 ? (
        scope === "favorites" || activeFilters.length ? (
          <div className="flex flex-col items-start gap-3 px-4 py-6">
            <p className="text-sm text-[#9BA19A]">
              {ui.t(
                scope === "favorites" && !favoriteCount
                  ? "discover.noFavs"
                  : activeFilters.length
                    ? "discover.noMatchFilters"
                    : "discover.empty",
              )}
            </p>
            {activeFilters.length ? (
              <Button data-fusion-btn="secondary" variant="outline" onClick={() => setFilters(NO_FILTERS)}>
                {ui.t("filter.clearAll")}
              </Button>
            ) : null}
          </div>
        ) : (
          <div
            data-fusion-empty=""
            className="m-4 flex flex-col items-start gap-4 border-2 border-dashed border-white/15 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6"
          >
            <div className="flex items-start gap-3">
              <Rocket aria-hidden="true" className={cx("mt-0.5 h-6 w-6 shrink-0", ACCENT_TEXT)} />
              <div>
                <h3 className="text-lg font-black leading-tight">{ui.t("discover.emptyTitle")}</h3>
                <p className="mt-1 max-w-[46ch] text-sm leading-6 text-[#9BA19A]">{ui.t("discover.emptyBody")}</p>
              </div>
            </div>
            <Button data-fusion-btn="primary" size="lg" onClick={onLaunch} className="w-full shrink-0 sm:w-auto">
              <Rocket aria-hidden="true" className="h-4 w-4" />
              {ui.t("hero.launch")}
            </Button>
          </div>
        )
      ) : null}
      <ul
        className={
          view === "grid"
            ? "grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
            : "mt-2 divide-y divide-white/[0.06] pb-1 lg:mt-0"
        }
      >
        {sorted.slice(0, visible).map((row, i) => {
          const { index, market, mcap, volume } = row;
          const perToken = perTokenValue(row, ui.f.price),
            backing = backingText(row);
          const navLabel = perToken.nav.kind === "some" && (
            <span className="block text-[10px] font-normal uppercase tracking-wide text-[#7C827C]">
              {ui.t(perToken.nav.value.labelKey)}
            </span>
          );
          const navTitle = perToken.nav.kind === "some" ? ui.t(perToken.nav.value.titleKey) : undefined;
          const open = () => (market ? ctx.open(index.token) : openToken(index.token));
          const status = ctx.quickBuy?.feedback;
          const feedback = status &&
            same(status.token, index.token) &&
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
            );
          const mark = stats[low(index.token)];
          const statsBlock = mark?.blockNumber;
          const valuationTitle = mark?.missingContract
            ? ui.t("discover.noTokenCode")
            : mark?.error && ui.t("table.degraded");
          const rowKey = `${snap.live?.chainId ?? BASE_CHAIN_ID}:${index.token}`;
          const change = index.change;
          const fresh = index.launchedAt > 0 && now - index.launchedAt < 3 * DAY;
          const tags = (
            <>
              {index.launchVenue && <span className="text-[10px] text-[#9BA19A]">Fusion · Clanker</span>}
              {index.version && (
                <span
                  className="shrink-0 font-mono text-[10px] text-[#9BA19A]"
                  title={`Clanker ${index.version.toUpperCase()}`}
                >
                  {index.version.toUpperCase()}
                </span>
              )}
              {fresh ? <Sticker tone="new">{ui.t("discover.new")}</Sticker> : null}
              {hot.has(index.token) ? <Sticker tone="hot">{ui.t("discover.hot")}</Sticker> : null}
            </>
          );
          if (view === "grid") {
            return (
              <li key={rowKey} title={valuationTitle} data-market-block={statsBlock} className="group relative">
                <button
                  type="button"
                  onClick={open}
                  className={cx(
                    "flex w-full flex-col overflow-hidden border border-white/10 text-left transition-colors hover:bg-white/[0.03]",
                    R_CTRL,
                  )}
                >
                  <TokenAvatar seed={index.token} symbol={index.symbol} src={index.logoURI} size="lg" />
                  <span className="flex flex-1 flex-col gap-1.5 p-3">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-black">{index.symbol}</span>
                      {tags}
                    </span>
                    <span className="block truncate text-xs text-[#9BA19A]">{indexName(ui, index)}</span>
                    <span className="flex items-baseline justify-between gap-2">
                      {perToken.nav.kind === "some" ? (
                        <span className="min-w-0 truncate font-mono text-xs" title={navTitle}>
                          <span className="text-[#7C827C]">{ui.t(perToken.nav.value.labelKey)} </span>
                          <span className="font-bold">{perToken.text}</span>
                        </span>
                      ) : (
                        <span className="font-mono text-xs">
                          <span className="text-[#7C827C]">{ui.t("discover.col.mcap")} </span>
                          <span className="font-bold">{mcap === null ? "—" : ui.f.big(mcap)}</span>
                        </span>
                      )}
                      <span className={cx("font-mono text-xs font-bold", toneText(ui, change ?? 0))}>
                        {change === undefined ? "—" : ui.f.pct(change)}
                      </span>
                    </span>
                    <span className="flex items-baseline justify-between gap-2 font-mono text-[11px]">
                      <span>
                        <span className="text-[#7C827C]">{ui.t("discover.col.vault")} </span>
                        <span className={ACCENT_TEXT}>{backing ?? "—"}</span>
                      </span>
                      <span className="text-[#7C827C]">
                        {index.launchedAt > 0 ? ui.f.duration(now - index.launchedAt) : ""}
                      </span>
                    </span>
                  </span>
                </button>
                {star(index, "right-2 top-6")}
                <div className="pointer-events-none absolute inset-x-0 top-0 flex aspect-square items-end p-3">
                  <div className="pointer-events-auto w-full">{buyBtn(index, "card")}</div>
                </div>
                {feedback}
              </li>
            );
          }
          return (
            <li
              key={rowKey}
              title={valuationTitle}
              data-market-block={statsBlock}
              className={cx(
                "group relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3 pl-11 pr-4 transition-colors hover:bg-white/[0.03]",
                TABLE_COLS,
              )}
            >
              <button
                type="button"
                onClick={open}
                aria-label={ui.t("discover.open", { market: index.symbol })}
                className="absolute inset-0 z-[1]"
              />
              <span
                className={cx("hidden font-mono text-xs font-bold lg:block", i < 3 ? ACCENT_TEXT : "text-[#7C827C]")}
              >
                {i + 1}
              </span>
              <span className="flex min-w-0 items-center gap-3">
                <TokenAvatar seed={index.token} symbol={index.symbol} src={index.logoURI} size="sm" />
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5 overflow-hidden whitespace-nowrap lg:flex-wrap">
                    <span className="text-sm font-bold">{index.symbol}</span>
                    {tags}
                    {index.launchedAt > 0 ? (
                      <span className="hidden font-mono text-[11px] text-[#7C827C] sm:inline">
                        {ui.f.duration(now - index.launchedAt)}
                      </span>
                    ) : null}
                  </span>
                  <span className="block truncate text-xs text-[#9BA19A]">{indexName(ui, index)}</span>
                  <span className="mt-0.5 block truncate font-mono text-[11px] text-[#7C827C] lg:hidden">
                    {ui.t("discover.metaShort", { vault: backing ?? "—" })}
                  </span>
                </span>
              </span>
              <span className="hidden lg:flex">{buyBtn(index, "row")}</span>
              <span className="flex shrink-0 flex-col items-end gap-1.5 lg:hidden">
                <span className="flex flex-col items-end font-mono leading-tight" title={navTitle}>
                  {navLabel}
                  <span className="text-sm font-semibold">{perToken.text}</span>
                  <span className={cx("text-xs", toneText(ui, change ?? 0))}>
                    {change === undefined ? "—" : ui.f.pct(change)}
                  </span>
                </span>
                {buyBtn(index, "row")}
              </span>
              <span className="hidden text-right font-mono text-sm font-semibold lg:block" title={navTitle}>
                {perToken.text}
                {navLabel}
              </span>
              <span className={cx("hidden text-right font-mono text-sm lg:block", toneText(ui, change ?? 0))}>
                {change === undefined ? "—" : ui.f.pct(change)}
                {index.spark ? (
                  <span className="mt-1 flex justify-end">
                    <Sparkline points={index.spark} className="h-[18px] w-[64px]" />
                  </span>
                ) : null}
              </span>
              <span className="hidden text-right font-mono text-sm lg:block">
                {mcap === null ? "—" : ui.f.big(mcap)}
              </span>
              <span className="hidden text-right lg:block">
                <span className={cx("block font-mono text-sm font-semibold", ACCENT_TEXT)}>{backing ?? "—"}</span>
              </span>
              <span
                className={cx(
                  "hidden text-right font-mono text-sm lg:block",
                  (index.vaultGrowth ?? 0) > 0 ? ACCENT_TEXT : "text-[#9BA19A]",
                )}
              >
                {index.vaultGrowth === undefined ? "—" : ui.f.pct(index.vaultGrowth)}
              </span>
              <span className="hidden text-right font-mono text-sm lg:block">
                {volume === null ? "—" : ui.f.big(volume)}
              </span>
              <span className="hidden text-right font-mono text-sm text-[#D4D4D4] lg:block">
                {index.holders ? ui.f.int(index.holders) : "—"}
              </span>
              {star(index, "left-2 top-1/2")}
              {feedback}
            </li>
          );
        })}
        {more ? (
          <li
            ref={sentinel}
            className="col-span-full flex items-center justify-center gap-2 px-4 py-4 font-mono text-xs text-[#7C827C]"
          >
            <span aria-hidden="true" className="h-2 w-2 animate-pulse bg-[var(--fusion-accent,#D0FF00)]" />
            {ui.t("discover.loadingMore")}
          </li>
        ) : sorted.length > MARKETS_PAGE ? (
          <li className="col-span-full px-4 py-4 text-center font-mono text-xs text-[#7C827C]">
            {ui.t("discover.allShown", { n: sorted.length })}
          </li>
        ) : null}
      </ul>
    </>
  );
}

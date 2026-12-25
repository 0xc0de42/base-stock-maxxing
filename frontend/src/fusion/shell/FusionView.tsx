"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { none, some } from "@fusion/catalog-contracts";
import { ArrowUp, Compass, Layers, Menu, RefreshCw, Rocket, Send, Star, Twitter, Wallet, X } from "lucide-react";
import { CLOCK_TICK_MS } from "../../config/constants";
import { assetViewQuery } from "../assets/views";
import { useDiscoverTotals } from "../assets/useDiscoverTotals";
import { useAssetData, useMarketRow, usePortfolioAssets } from "../assets/useAssetData";
import { rowAddress } from "../assetTable/cells";
import { assetDeployment } from "../assetTable/deployment";
import { DISCOVER_DEFAULT_SORT } from "../assetTable/sorts";
import { FUSION_MOTION_CSS } from "../Brand";
import { type Address, nowSeconds, type Params, same, shortAddress, type Tab } from "../core";
import { launchCapability } from "../combined/capability";
import { CreateView } from "../create/CreateView";
import { DesignPanel } from "../design/DesignPanel";
import { designVars } from "../design/designVars";
import { SHOW_DESIGN_PANEL } from "../design/flags";
import { FUSION_CSS, SWATCH_CSS } from "../design/skinCss";
import { useDesign } from "../design/useDesign";
import { DetailReadState, DetailRefreshWarning } from "../detail/DetailReadState";
import { CombinedDetailView } from "../combined/CombinedDetailView";
import { DetailView } from "../detail/DetailView";
import { H0MarketActions } from "../detail/H0MarketActions";
import { AssetDiscoverStats } from "../discover/AssetDiscoverStats";
import { AssetTicker } from "../discover/AssetTicker";
import { DiscoverStats } from "../discover/DiscoverStats";
import { DiscoverView } from "../discover/DiscoverView";
import { Hero } from "../discover/Hero";
import type { Scope } from "../discover/scope";
import { TrendingNewsBar } from "../discover/TrendingNewsBar";
import { indexClientForFactory } from "../index/deployments";
import { OriginalIndexDetail } from "../index/OriginalIndexDetail";
import { H0MarketDetail } from "../live/H0MarketDetail";
import { type TokenSnapshotIdentity, validHostIdentity } from "../live/hostReads";
import type { FusionRuntime } from "../ports";
import { BASE_CSS } from "../ui/baseCss";
import { Button, BUTTON_CSS } from "../ui/Button";
import { cx } from "../ui/classNames";
import { StateNotice } from "../ui/StateNotice";
import { ACCENT_TEXT, FILL_GREEN, FILL_RED, R_CTRL, R_PANEL, SOLID_GREEN, SOLID_RED } from "../ui/tokens";
import { useFusionSnapshot } from "../useSnapshot";
import { AppLoader, AppLoaderPage } from "./AppLoader";
import type { Ctx, DiscoverContext, Ui, WalletView } from "./context";
import { createFormat } from "./format";
import { matchesPortfolioScope, parseFusionRoute, portfolioPath } from "./navigation";
import { SectionBoundary } from "./SectionBoundary";
import { useFusionNavigation } from "./useFusionNavigation";
import { useShellSnapshot } from "./useShellSnapshot";
import { useTokenDetail } from "./useTokenDetail";
import { useTransactionRecovery } from "./useTransactionRecovery";

/** Fusion's community channels for the side menu. A channel without an account yet has no button. */
const COMMUNITY_URLS: { x?: string; telegram?: string } = {};

function useNow() {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(nowSeconds());
    const timer = setInterval(() => setNow(nowSeconds()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

interface NavItem {
  key: string;
  label: string;
  short?: string;
  icon: typeof Rocket;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  current?: boolean;
  dot?: boolean;
  expanded?: boolean;
}

export function FusionView({
  runtime,
  marketScope,
  walletScope,
}: {
  runtime: FusionRuntime;
  walletScope?: string;
  marketScope?: { current: Scope };
}) {
  const { wallet, i18n, notify, backend } = runtime;
  const zh = (i18n.locale || "").toLowerCase().startsWith("zh");
  const t = (key: string, params?: Params) => i18n.t(key, undefined, params);
  const { location, navigate } = useFusionNavigation(walletScope);
  const nativeDeployments = runtime.liveBackend
    ? (runtime.liveBackend.deployments ?? [runtime.liveBackend.manifest])
    : [];
  const indexDeployments = [
    runtime.indexClient,
    runtime.previousIndexClient,
    ...(runtime.previousVaultClients ?? []),
  ].flatMap((client) => (client ? [client.manifest] : []));
  const route = parseFusionRoute(location, [...indexDeployments, ...nativeDeployments]);
  const tab = route.kind === "launch" ? "launch" : "discover";
  /** A section that failed on one page is tried again on the next. */
  const pageKey = location.pathname;
  const detail = route.kind === "portfolio" ? route : null;
  const tick = useNow();
  const account = wallet.isConnected && !wallet.isWrongNetwork ? wallet.address : undefined;
  useTransactionRecovery(backend, account);
  // Unified mode: tables read /api/v1/load, the shell reads only factory/quote/wallet context, and a market
  // is read when opened. The aggregate market load stays only for the rollback path; the two never run together.
  const deployment = assetDeployment(runtime);
  const unified = deployment.kind === "some";
  const aggregate = useFusionSnapshot(backend, account, !unified);
  const shell = useShellSnapshot(backend, account, unified);
  const { snap: loaded, loadError, refresh: refreshSnapshot } = unified ? shell : aggregate;
  // During connection Discover can continue displaying the public market data.
  // Wallet-specific snapshots and drafts must always belong to the active scope.
  const snap =
    !walletScope || loaded?.scope === walletScope
      ? loaded
      : loaded?.live && !loaded.live.account && !loaded.user
        ? { ...loaded, scope: walletScope }
        : null;
  const shellChainId = snap?.live?.chainId;
  const detailIdentity =
    unified && detail && shellChainId !== undefined
      ? some({ chainId: shellChainId, address: detail.token })
      : none<TokenSnapshotIdentity>();
  const tokenDetail = useTokenDetail(backend, detailIdentity, account);
  const refreshDetail = tokenDetail.refresh;
  const refresh = useCallback(async () => {
    await Promise.all([refreshSnapshot(), unified ? refreshDetail() : undefined]);
  }, [refreshSnapshot, refreshDetail, unified]);
  // Section 01 and the ticker summarize the default Discover snapshot; the market list owns its own query.
  const summaryQuery =
    deployment.kind === "some"
      ? assetViewQuery(deployment.value, "discover", "", ["fusion"], DISCOVER_DEFAULT_SORT)
      : undefined;
  const summary = useAssetData(summaryQuery?.kind === "ok" ? some(summaryQuery.value) : none());
  const totals = useDiscoverTotals(
    summaryQuery?.kind === "ok" ? some(summaryQuery.value) : none(),
    summary.snapshot.kind === "some" ? summary.snapshot.value.snapshotId : undefined,
  );
  // The full-page loader covers only the first visit: once a page has been shown, lists load in place.
  const awaitingMarkets =
    summaryQuery?.kind === "ok" &&
    route.kind === "discover" &&
    summary.snapshot.kind === "none" &&
    summary.state.status === "loading";
  const pageShown = useRef(false);
  useEffect(() => {
    if (!awaitingMarkets) pageShown.current = true;
  }, [awaitingMarkets]);
  const confirmations = runtime.quickBuy?.confirmations;
  const lastConfirmation = useRef(confirmations);
  useEffect(() => {
    if (confirmations !== lastConfirmation.current) {
      lastConfirmation.current = confirmations;
      void refresh();
    }
  }, [confirmations, refresh]);
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    // Keep the icon turning long enough to read as feedback, even when the load fails instantly.
    await Promise.all([refresh(), new Promise((resolve) => setTimeout(resolve, 600))]);
    setRetrying(false);
  };
  const retryButton = (
    <Button
      data-fusion-btn="secondary"
      variant="outline"
      disabled={retrying}
      aria-busy={retrying}
      onClick={() => void retry()}
      className="w-full sm:w-auto"
    >
      <RefreshCw aria-hidden="true" className={cx("h-4 w-4", retrying && "animate-spin")} />
      {t("load.retry")}
    </Button>
  );
  // Chinese convention: red is up. Elsewhere green is up.
  const redUp = zh;
  const ui: Ui = {
    t,
    zh,
    f: createFormat(zh, t),
    upText: redUp ? "text-[#F6465D]" : "text-[#2EBD85]",
    downText: redUp ? "text-[#2EBD85]" : "text-[#F6465D]",
    buyClass: redUp ? SOLID_RED : SOLID_GREEN,
    sellClass: redUp ? SOLID_GREEN : SOLID_RED,
    buyFill: redUp ? FILL_RED : FILL_GREEN,
    sellFill: redUp ? FILL_GREEN : FILL_RED,
  };
  const walletView: WalletView = {
    accounts: wallet.accounts,
    selectAccount: wallet.selectAccount,
    requestAccounts: wallet.requestAccounts,
    addLocalNetwork: wallet.addLocalNetwork,
    localWalletRpc: wallet.localWalletRpc,
    address: wallet.address,
    isConnected: wallet.isConnected,
    isWrongNetwork: wallet.isWrongNetwork,
  };
  const connectionPending = useRef(false);
  const [connecting, setConnecting] = useState(false);
  const connect = async () => {
    if (connectionPending.current) return;
    connectionPending.current = true;
    setConnecting(true);
    try {
      await wallet.connect();
    } catch {
      notify.warning(t("wallet.connectUnavailable"));
    } finally {
      connectionPending.current = false;
      setConnecting(false);
    }
  };
  const switchNetwork = async () => {
    try {
      await wallet.switchChain();
    } catch {
      notify.warning(t("wallet.switchUnavailable"));
    }
  };
  const goTab = (next: Tab) => {
    navigate(next === "launch" ? "/launch" : "/");
  };
  const closeDetail = () => goTab("discover");
  const openDetail = (token: Address, identity?: TokenSnapshotIdentity) => {
    if (
      identity &&
      (shellChainId === undefined || !validHostIdentity(identity, shellChainId) || !same(identity.address, token))
    ) {
      navigate("/portfolio");
      return;
    }
    navigate(portfolioPath(token));
  };
  const [design, setDesign] = useDesign();
  const ctx: Ctx | null = snap
    ? {
        ui,
        snap,
        backend,
        liveBackend: runtime.liveBackend,
        indexClient: runtime.indexClient,
        launch: launchCapability(runtime),
        indexSigner: runtime.indexSigner,
        indexSession: runtime.indexSession,
        wallet: walletView,
        notify,
        now: tick ?? snap.now,
        refresh,
        connect,
        switchNetwork: () => void switchNetwork(),
        open: openDetail,
        quickBuy: runtime.quickBuy,
        navStyle: design.navStyle,
      }
    : null;
  // Public rows belong to the configured deployment. A failed shell read must never request accounts.
  const discoverCtx: DiscoverContext | null =
    unified && (!ctx || loadError)
      ? {
          ui,
          wallet: walletView,
          connect,
          now: tick ?? nowSeconds(),
          snap: null,
          notify,
          liveBackend: runtime.liveBackend,
          indexClient: runtime.indexClient,
        }
      : ctx;
  const chainReady = !!discoverCtx?.snap;
  const [showTop, setShowTop] = useState(false);
  const showScope = (scope: "favorites" | "holdings") => {
    goTab("discover");
    setTimeout(() => window.dispatchEvent(new CustomEvent("fusion:scope", { detail: scope })), 0);
  };
  useEffect(() => {
    const onScroll = () => setShowTop(window.scrollY > 600);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  // Demo-host hook: the style-exploration frames switch the built-in skin off to compare older directions.
  const skinOn = !(
    typeof window !== "undefined" && (window as unknown as { __fusionSkin?: string }).__fusionSkin === "off"
  );
  const detailIndex = ctx && detail ? (ctx.snap.indexes.find((item) => same(item.token, detail.token)) ?? null) : null;

  // Unified: the opened market's own verified read. Rollback: the market inside the aggregate snapshot.
  const openedRead = tokenDetail.detail.status === "ready" ? tokenDetail.detail : undefined;
  const detailLive = unified ? openedRead?.live : ctx?.snap.live;
  const liveMarket = unified
    ? openedRead?.market
    : ctx?.snap.live?.markets.find((market) => detail && same(market.token.address, detail.token));
  const marketRow = useMarketRow(
    deployment,
    detail?.token,
    summary.pages.flatMap((page) => page.rows),
  );
  const portfolioAssets = usePortfolioAssets(deployment, liveMarket, marketRow);
  const owner =
    liveMarket && detailLive
      ? { chainId: detailLive.chainId, factory: liveMarket.factory ?? detailLive.factory }
      : undefined;
  const invalidLink = route.kind === "invalid" || !!(detail && owner && !matchesPortfolioScope(detail, owner));
  const canonicalPath = detail && owner && !invalidLink ? portfolioPath(detail.token, owner) : undefined;
  useEffect(() => {
    // Add scope only after factory verification. This is still the same browser history entry.
    if (canonicalPath) navigate(canonicalPath, true);
  }, [canonicalPath, navigate]);
  const resolvedMarket =
    liveMarket && detailLive
      ? runtime.resolveMarket
        ? runtime.resolveMarket(liveMarket, detailLive)
        : runtime.liveBackend &&
            runtime.liveBackend.manifest.venue === liveMarket.venue &&
            same(liveMarket.factory ?? detailLive.factory, runtime.liveBackend.manifest.contracts.factory)
          ? { backend: runtime.liveBackend, snapshot: detailLive.deployments?.[liveMarket.venue] ?? detailLive }
          : undefined
      : undefined;
  const detailSymbol =
    liveMarket?.token.symbol ?? detailIndex?.symbol ?? (unified && detail ? shortAddress(detail.token) : undefined);
  const hasDetail = !!detail || invalidLink;
  const detailIndexClient = indexClientForFactory(
    owner?.factory,
    runtime.indexClient,
    runtime.previousIndexClient,
    ...(runtime.previousVaultClients ?? []),
  );
  const marketView =
    ctx &&
    detailLive &&
    liveMarket?.issuanceModel === "deposit" &&
    detailIndexClient &&
    runtime.indexSigner &&
    runtime.indexSession ? (
      <OriginalIndexDetail
        key={[detailLive.chainId, liveMarket.factory ?? detailLive.factory, liveMarket.vault, account].join(":")}
        client={detailIndexClient}
        snapshot={detailLive}
        market={liveMarket}
        account={account}
        wrongNetwork={wallet.isWrongNetwork}
        signer={runtime.indexSigner}
        session={runtime.indexSession}
        onBack={closeDetail}
        onConfirmed={refresh}
        assets={portfolioAssets.rows}
        assetsPending={portfolioAssets.pending}
        onOpen={openDetail}
        onConnect={() => void connect()}
        connecting={connecting}
        onSwitchNetwork={() => void switchNetwork()}
      />
    ) : ctx && liveMarket && detailLive ? (
      <H0MarketDetail
        t={ctx.ui.t}
        market={liveMarket}
        snapshot={resolvedMarket?.snapshot ?? detailLive}
        onBack={closeDetail}
        renderActions={
          resolvedMarket &&
          (({ snapshot, market }) => (
            <H0MarketActions
              backend={resolvedMarket.backend}
              snapshot={snapshot}
              market={market}
              account={account}
              wrongNetwork={wallet.isWrongNetwork}
              onConfirmed={refresh}
            />
          ))
        }
      />
    ) : ctx && detailIndex ? (
      <DetailView ctx={ctx} index={detailIndex} onBack={closeDetail} />
    ) : null;
  const retryDetail = () => void tokenDetail.refresh();
  const detailView = invalidLink ? (
    <StateNotice
      tone="danger"
      live="assertive"
      title={t("detail.failedTitle")}
      body={t(
        route.kind === "invalid" && route.reason === "address"
          ? "detail.error.invalidAddress"
          : "detail.error.invalidIdentity",
      )}
      action={
        <Button variant="outline" onClick={closeDetail}>
          {t("discover.title")}
        </Button>
      }
    />
  ) : // A combined-launch portfolio is read only through its port; it never falls back to the legacy detail reads.
  ctx && detail && ctx.launch.kind === "combined" && ctx.launch.port.ownsPortfolio(detail.token) ? (
    <CombinedDetailView
      key={detail.token}
      ctx={ctx}
      port={ctx.launch.port}
      portfolio={detail.token}
      onBack={closeDetail}
    />
  ) : !unified && ctx && detail && !marketView ? (
    <DetailReadState
      ui={ui}
      state={{ status: "failed", error: { code: "NOT_FOUND" } }}
      onBack={closeDetail}
      onRetry={() => void refreshSnapshot()}
    />
  ) : // The address decides the page: a market link shows this market's loader before the chain read starts.
  unified && !ctx && detail ? (
    <DetailReadState
      ui={ui}
      state={loadError ? { status: "failed", error: { code: "READ_FAILED" } } : { status: "loading" }}
      row={marketRow}
      onBack={closeDetail}
      onRetry={() => void retry()}
    />
  ) : !unified || !ctx || !detail ? (
    marketView
  ) : tokenDetail.detail.status === "ready" ? (
    <div className="space-y-4">
      {tokenDetail.detail.refreshError.kind === "some" && (
        <DetailRefreshWarning ui={ui} error={tokenDetail.detail.refreshError.value} onRetry={retryDetail} />
      )}
      {marketView}
    </div>
  ) : tokenDetail.detail.status === "closed" ? null : (
    <DetailReadState ui={ui} state={tokenDetail.detail} row={marketRow} onBack={closeDetail} onRetry={retryDetail} />
  );
  const portfolio = (
    <SectionBoundary t={t} section="portfolio" resetKey={pageKey}>
      {detailView}
    </SectionBoundary>
  );

  const [moreOpen, setMoreOpen] = useState(false);
  // Discover stays a section of the home page: the nav link returns there and scrolls to it.
  // Scrolling uses CSS scroll-behavior (smooth, or instant under reduced motion) from BASE_CSS.
  const marketsRef = useRef<HTMLElement | null>(null);
  const goMarkets = () => {
    goTab("discover");
    setTimeout(() => marketsRef.current?.scrollIntoView({ block: "start" }), 0);
  };
  const sheetOpen = hasDetail && design.navStyle === "sheet";
  const onRootKeyDown = (event: { key: string }) => {
    if (event.key !== "Escape") return;
    if (moreOpen) setMoreOpen(false);
    else if (sheetOpen) closeDetail();
  };
  const onHome = tab === "discover" && !hasDetail;
  const navItems: NavItem[] = [
    ...(design.navStyle === "home"
      ? [
          {
            key: "home",
            label: t("app.name"),
            icon: Compass,
            onClick: () => goTab("discover"),
          },
        ]
      : []),
    {
      key: "markets",
      label: t("nav.markets"),
      icon: Layers,
      onClick: goMarkets,
      current: onHome,
    },
    {
      key: "launch",
      label: t("hero.launch"),
      short: t("nav.launch"),
      icon: Rocket,
      disabled: !chainReady,
      onClick: () => goTab("launch"),
      current: tab === "launch" && !hasDetail,
    },
    {
      key: "favs",
      label: t("discover.scope.favorites"),
      icon: Star,
      onClick: () => showScope("favorites"),
    },
    {
      key: "wallet",
      label: walletView.isConnected && walletView.address ? shortAddress(walletView.address) : t("wallet.connect"),
      short: walletView.isConnected && walletView.address ? shortAddress(walletView.address) : t("nav.wallet"),
      icon: Wallet,
      onClick: () => (walletView.isConnected ? showScope("holdings") : connect()),
      disabled: connecting || (walletView.isConnected && !chainReady),
      dot: walletView.isConnected,
    },
  ];
  const linkItems: NavItem[] = [
    ...(COMMUNITY_URLS.x ? [{ key: "x", label: t("side.x"), icon: Twitter, href: COMMUNITY_URLS.x }] : []),
    ...(COMMUNITY_URLS.telegram ? [{ key: "tg", label: t("side.tg"), icon: Send, href: COMMUNITY_URLS.telegram }] : []),
  ];
  const topItem: NavItem = {
    key: "top",
    label: t("common.top"),
    icon: ArrowUp,
    onClick: () => window.scrollTo({ top: 0 }),
  };

  if (awaitingMarkets && !pageShown.current)
    return (
      <AppLoaderPage
        name={t("app.name")}
        state="loading"
        status={t("load.loading")}
        slow={{
          status: t("load.slow"),
          action: (
            <Button
              data-fusion-btn="secondary"
              variant="outline"
              onClick={() => window.location.reload()}
              className="w-full sm:w-auto"
            >
              <RefreshCw aria-hidden="true" className="h-4 w-4" />
              {t("load.retry")}
            </Button>
          ),
        }}
      />
    );

  // Pages other than Discover show a failed chain read in their own place.
  const chainFailed = unified && !ctx && loadError;

  return (
    <div
      data-fusion-root=""
      data-live-block={snap?.live?.block.number}
      onKeyDown={onRootKeyDown}
      data-skin={skinOn ? "fusion" : undefined}
      data-fusion-tex={design.texture === "none" ? undefined : design.texture}
      data-fusion-glow={design.glow === "none" ? undefined : design.glow}
      data-fusion-after={design.glow !== "none" || design.grainOverlay ? "" : undefined}
      data-fusion-band={design.hazardBand ? "on" : undefined}
      data-fusion-launch={design.hazardLaunch ? "on" : undefined}
      data-fusion-tag={design.hazardTag ? "on" : undefined}
      data-fusion-head={design.headings}
      data-fusion-hover={design.rowHover}
      data-fusion-progress={design.progressStyle}
      data-fusion-index={design.indexStyle}
      style={skinOn ? designVars(design) : undefined}
      className="min-h-screen w-full bg-[#050606] text-white"
    >
      <style>{BASE_CSS + "\n" + BUTTON_CSS + "\n" + FUSION_MOTION_CSS}</style>
      {skinOn ? <style>{FUSION_CSS + "\n" + SWATCH_CSS}</style> : null}
      {skinOn ? <div data-hz-band="" aria-hidden="true" /> : null}
      <SectionBoundary t={t} section="ticker" resetKey={pageKey} inset>
        {design.ticker && unified ? (
          <AssetTicker
            ui={ui}
            data={summary}
            open={chainReady ? (row) => openDetail(rowAddress(row), row.identity) : undefined}
          />
        ) : design.ticker && ctx ? (
          <TrendingNewsBar ctx={ctx} />
        ) : null}
      </SectionBoundary>
      <div className="mx-auto w-full max-w-[1200px] space-y-4 px-3 pb-28 pt-4 sm:px-5 lg:pb-6 lg:pr-20 min-[1360px]:pr-5">
        {snap?.live?.warnings.length ? (
          <div className="text-xs text-neutral-400">
            {snap.live.warnings.map((warning) => (
              <p role="alert" key={warning.message}>
                {warning.message}
              </p>
            ))}
          </div>
        ) : null}
        {loadError && ctx ? (
          <StateNotice tone="warning" title={t("load.stale")} body={t("load.staleBody")} action={retryButton} />
        ) : null}
        {chainFailed && onHome ? (
          <StateNotice tone="warning" title={t("load.chainFailed")} body={t("load.chainBody")} action={retryButton} />
        ) : null}
        {!unified && loadError && !ctx ? (
          <StateNotice
            tone="danger"
            live="assertive"
            title={t("load.error")}
            body={t("load.errorBody")}
            action={retryButton}
          />
        ) : discoverCtx && tab === "discover" && !((ctx || unified) && hasDetail && design.navStyle !== "sheet") ? (
          <div className="space-y-4 lg:space-y-6">
            <div className={cx(R_PANEL, "border border-white/[0.08] bg-[#0A0C0B]")}>
              <SectionBoundary t={t} section="hero" inset>
                <Hero
                  ui={ui}
                  onLaunch={chainReady ? () => goTab("launch") : undefined}
                  connecting={!chainReady && !loadError}
                />
              </SectionBoundary>
              <SectionBoundary t={t} section="stats" inset>
                {unified ? (
                  <AssetDiscoverStats
                    ui={ui}
                    data={summary}
                    read={totals}
                    onOpen={chainReady ? (token) => openDetail(token) : undefined}
                  />
                ) : (
                  ctx && <DiscoverStats ctx={ctx} />
                )}
              </SectionBoundary>
            </div>
            <SectionBoundary t={t} section="discover">
              <DiscoverView
                ctx={discoverCtx}
                onLaunch={() => goTab("launch")}
                sectionRef={marketsRef}
                marketScope={marketScope}
              />
            </SectionBoundary>
          </div>
        ) : hasDetail && design.navStyle !== "sheet" && (ctx || unified) ? (
          portfolio
        ) : !ctx ? (
          chainFailed ? (
            <AppLoader name={t("app.name")} state="failed" message={t("load.chainFailed")} action={retryButton} />
          ) : (
            <AppLoader
              name={t("app.name")}
              state="loading"
              status={t(tab === "launch" ? "load.launch" : "load.loading")}
              slow={{ status: t("load.slow") }}
            />
          )
        ) : (
          <SectionBoundary t={t} section="launch" resetKey={pageKey}>
            <CreateView key={walletScope} ctx={ctx} onBack={() => goTab("discover")} />
          </SectionBoundary>
        )}
      </div>
      <nav
        aria-label={t("side.label")}
        className="fixed right-3 top-1/2 z-50 hidden -translate-y-1/2 flex-col items-center gap-2 lg:flex"
      >
        <style>{"@keyframes h-side-in{from{opacity:0;transform:scale(.6)}to{opacity:1;transform:none}}"}</style>
        {[...navItems, ...linkItems, ...(showTop ? [topItem] : [])].map((item) => {
          const cls = cx(
            "relative grid h-12 w-12 place-items-center disabled:opacity-50 border-2 border-[#070808] bg-[var(--fusion-accent,#D0FF00)] text-[#070808]",
            R_CTRL,
          );
          const inner = (
            <>
              <item.icon aria-hidden="true" className="h-5 w-5" />
              {item.dot ? (
                <span
                  aria-hidden="true"
                  className="absolute right-1 top-1 h-2 w-2 rounded-full border border-[#070808] bg-[#3DD68C]"
                />
              ) : null}
            </>
          );
          return item.href ? (
            <a
              key={item.key}
              data-fusion-side=""
              href={item.href}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={item.label}
              title={item.label}
              className={cls}
            >
              {inner}
            </a>
          ) : (
            <button
              key={item.key}
              type="button"
              data-fusion-side=""
              style={
                item.key === "top"
                  ? {
                      animation: "h-side-in .2s cubic-bezier(.2,.8,.2,1) both",
                    }
                  : undefined
              }
              aria-label={item.label}
              title={item.label}
              disabled={item.disabled}
              aria-current={item.current ? "page" : undefined}
              onClick={item.onClick}
              className={cls}
            >
              {inner}
            </button>
          );
        })}
      </nav>
      {/* Phones and tablets: a labelled bottom bar replaces the rail so it never covers content. */}
      <nav
        aria-label={t("nav.label")}
        data-fusion-bottom=""
        className="fixed inset-x-0 bottom-0 z-50 border-t-2 border-white/80 bg-[#0A0C0B] pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        {moreOpen ? (
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={() => setMoreOpen(false)}
            className="fixed inset-0 -z-10 cursor-default bg-black/40"
          />
        ) : null}
        {moreOpen ? (
          <div
            id="h-more-menu"
            className="absolute bottom-full right-2 mb-2 flex w-56 flex-col border-2 border-white/80 bg-[#0A0C0B] p-1 shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
          >
            {linkItems.map((item) => (
              <a
                key={item.key}
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setMoreOpen(false)}
                className="flex min-h-[44px] items-center gap-3 px-3 text-sm font-semibold hover:bg-white/[0.06]"
              >
                <item.icon aria-hidden="true" className="h-4 w-4" />
                {item.label}
              </a>
            ))}
          </div>
        ) : null}
        <ul className={cx("mx-auto grid max-w-[640px]", linkItems.length ? "grid-cols-5" : "grid-cols-4")}>
          {[
            ...navItems.filter((item) => item.key !== "home"),
            // The menu holds only the community links.
            ...(linkItems.length
              ? [
                  {
                    key: "more",
                    label: t("nav.more"),
                    icon: Menu,
                    onClick: () => setMoreOpen((open) => !open),
                    expanded: moreOpen,
                  } as NavItem,
                ]
              : []),
          ].map((item) => (
            <li key={item.key}>
              <button
                type="button"
                disabled={item.disabled}
                aria-current={item.current ? "page" : undefined}
                aria-expanded={item.key === "more" ? moreOpen : undefined}
                aria-controls={item.key === "more" ? "h-more-menu" : undefined}
                onClick={() => {
                  if (item.key !== "more") setMoreOpen(false);
                  item.onClick?.();
                }}
                data-fusion-tab=""
                className={cx(
                  "relative flex h-[60px] w-full flex-col disabled:opacity-50 items-center justify-center gap-1 px-1 text-[11px] font-semibold leading-none",
                  item.current || item.expanded ? ACCENT_TEXT : "text-[#9BA19A] hover:text-white",
                )}
              >
                {item.current ? (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-3 top-0 h-[3px] bg-[var(--fusion-accent,#D0FF00)]"
                  />
                ) : null}
                <span className="relative">
                  <item.icon aria-hidden="true" className="h-5 w-5" />
                  {item.dot ? (
                    <span aria-hidden="true" className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-[#3DD68C]" />
                  ) : null}
                </span>
                <span className="max-w-full truncate">{item.short ?? item.label}</span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      {showTop ? (
        <button
          type="button"
          data-fusion-top=""
          aria-label={topItem.label}
          title={topItem.label}
          onClick={topItem.onClick}
          className={cx("fixed bottom-[76px] right-3 z-40 grid h-11 w-11 place-items-center lg:hidden", R_CTRL)}
        >
          <ArrowUp aria-hidden="true" className="h-5 w-5" />
        </button>
      ) : null}
      {ctx && hasDetail && design.navStyle === "sheet" ? (
        <div className="fixed inset-0 z-[55] flex justify-end bg-black/60" onClick={closeDetail}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={detailSymbol}
            onClick={(event: { stopPropagation: () => void }) => event.stopPropagation()}
            className="h-full w-full max-w-[920px] overflow-y-auto border-l-2 border-white/80 bg-[#050606] p-3 sm:p-5"
            style={{
              animation: "h-sheet-in .28s cubic-bezier(.2,.8,.2,1) both",
            }}
          >
            <style>
              {"@keyframes h-sheet-in{from{transform:translateX(40px);opacity:0}to{transform:none;opacity:1}}"}
            </style>
            <div className="sticky top-0 z-10 -mx-3 mb-3 flex items-center justify-between border-b border-white/10 bg-[#050606] px-3 py-2 sm:-mx-5 sm:px-5">
              <span className="font-mono text-xs font-bold uppercase tracking-wider text-[#9BA19A]">
                {detailSymbol}
              </span>
              <button
                type="button"
                autoFocus
                onClick={closeDetail}
                aria-label={t("common.close")}
                className="grid h-10 w-10 place-items-center border-2 border-white/80 text-white"
              >
                <X aria-hidden="true" className="h-5 w-5" />
              </button>
            </div>
            {portfolio}
          </div>
        </div>
      ) : null}
      {skinOn && SHOW_DESIGN_PANEL ? <DesignPanel value={design} onChange={setDesign} /> : null}
    </div>
  );
}

"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { none, some, type Option } from "@fusion/catalog-contracts";
import { RefreshCw, X } from "lucide-react";
import { CLOCK_TICK_MS } from "../../config/constants";
import { logger } from "../../config/logger";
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
import { AssetDiscoverStats } from "../discover/AssetDiscoverStats";
import { AssetTicker } from "../discover/AssetTicker";
import { DiscoverView } from "../discover/DiscoverView";
import { Hero } from "../discover/Hero";
import type { Scope } from "../discover/scope";
import { indexClientForFactory } from "../index/deployments";
import { OriginalIndexDetail } from "../index/OriginalIndexDetail";
import { type TokenSnapshotIdentity, validHostIdentity } from "../live/hostReads";
import type { FusionRuntime } from "../ports";
import { BASE_CSS } from "../ui/baseCss";
import { Button, BUTTON_CSS } from "../ui/Button";
import { cx } from "../ui/classNames";
import { StateNotice } from "../ui/StateNotice";
import { R_PANEL } from "../ui/tokens";
import { AppLoader } from "./AppLoader";
import type { Ctx, DiscoverContext } from "./context";
import { matchesPortfolioScope, parseFusionRoute, portfolioPath } from "./navigation";
import { SectionBoundary } from "./SectionBoundary";
import { useFusionNavigation } from "./useFusionNavigation";
import { useShellSnapshot } from "./useShellSnapshot";
import { useTokenDetail } from "./useTokenDetail";
import { useTransactionRecovery } from "./useTransactionRecovery";

/** Fusion's community channels for the side menu. A channel without an account yet has no button. */
import { ShellLoader } from "./ShellLoader";
import { LaunchCelebration } from "./LaunchCelebration";
import { ShellNavigation } from "./ShellNavigation";
import { ShortcutHelp } from "./ShortcutHelp";
import { useShortcuts } from "./useShortcuts";
import { useWalletActions } from "./useWalletActions";
import { shellUi } from "./shellUi";
function useNow() {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(nowSeconds());
    const timer = setInterval(() => setNow(nowSeconds()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** Starts a refresh that nobody waits for. The hooks show a failed read themselves, so only a defect arrives here. */
function startRefresh(run: () => Promise<void>): void {
  run().catch((error: unknown) => logger.error("shell.refresh.defect", { error }));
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
  const indexDeployments = [
    runtime.indexClient,
    runtime.previousIndexClient,
    ...(runtime.previousVaultClients ?? []),
  ].flatMap((client) => (client ? [client.manifest] : []));
  const route = parseFusionRoute(location, indexDeployments);
  const tab = route.kind === "launch" ? "launch" : "discover";
  /** A section that failed on one page is tried again on the next. */
  const pageKey = location.pathname;
  const detail = route.kind === "portfolio" ? route : null;
  const tick = useNow();
  const account = wallet.isConnected && !wallet.isWrongNetwork ? wallet.address : undefined;
  useTransactionRecovery(backend, account);
  // Tables read /api/v1/load, the shell reads only factory, quote and wallet context, and a market is read when opened.
  const deployment = assetDeployment(runtime);
  const { snap: loaded, loadError, refresh: refreshSnapshot } = useShellSnapshot(backend, account);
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
    detail && shellChainId !== undefined
      ? some({ chainId: shellChainId, address: detail.token })
      : none<TokenSnapshotIdentity>();
  const tokenDetail = useTokenDetail(backend, detailIdentity, account);
  const refreshDetail = tokenDetail.refresh;
  const refresh = useCallback(async () => {
    await Promise.all([refreshSnapshot(), refreshDetail()]);
  }, [refreshSnapshot, refreshDetail]);
  // Section 01 and the ticker summarize the default Discover snapshot; the market list owns its own query.
  const summaryQuery = assetViewQuery({
    deployment,
    view: "discover",
    search: "",
    sources: ["fusion"],
    sort: DISCOVER_DEFAULT_SORT,
  });
  const summary = useAssetData(summaryQuery.kind === "ok" ? some(summaryQuery.value) : none());
  const totals = useDiscoverTotals(
    summaryQuery.kind === "ok" ? some(summaryQuery.value) : none(),
    summary.snapshot.kind === "some" ? summary.snapshot.value.snapshotId : undefined,
  );
  // The full-page loader covers only the first visit: once a page has been shown, lists load in place.
  const awaitingMarkets =
    summaryQuery.kind === "ok" &&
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
      startRefresh(refresh);
    }
  }, [confirmations, refresh]);
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    try {
      // Keep the icon turning long enough to read as feedback, even when the load fails instantly.
      await Promise.all([refresh(), new Promise((resolve) => setTimeout(resolve, 600))]);
    } finally {
      setRetrying(false);
    }
  };
  const startRetry = () => startRefresh(retry);
  const retryButton = (
    <Button
      data-fusion-btn="secondary"
      variant="outline"
      disabled={retrying}
      aria-busy={retrying}
      onClick={startRetry}
      className="w-full sm:w-auto"
    >
      <RefreshCw aria-hidden="true" className={cx("h-4 w-4", retrying && "animate-spin")} />
      {t("load.retry")}
    </Button>
  );
  const ui = shellUi(zh, t);
  const { walletView, connecting, connect, switchNetwork } = useWalletActions(runtime, t);
  const goTab = (next: Tab) => {
    navigate(next === "launch" ? "/launch" : "/");
  };
  const scopeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showScope = (scope: Scope) => {
    // A list that is about to open starts with this tab. One that is already open hears the event.
    if (marketScope) marketScope.current = scope;
    goTab("discover");
    // Only the latest choice counts, however fast they follow each other.
    clearTimeout(scopeTimer.current);
    scopeTimer.current = setTimeout(() => window.dispatchEvent(new CustomEvent("fusion:scope", { detail: scope })), 0);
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
  const [launched, setLaunched] = useState<Option<Address>>(none);
  const [design, setDesign] = useDesign();
  const ctx: Ctx | null = snap
    ? {
        ui,
        snap,
        backend,
        indexClient: runtime.indexClient,
        launch: launchCapability(runtime),
        indexSigner: runtime.indexSigner,
        indexSession: runtime.indexSession,
        wallet: walletView,
        notify,
        now: tick ?? snap.now,
        refresh,
        connect,
        switchNetwork,
        open: openDetail,
        onLaunched: (token) => setLaunched(some(token)),
        quickBuy: runtime.quickBuy,
        navStyle: design.navStyle,
      }
    : null;
  // Public rows belong to the configured deployment. A failed shell read must never request accounts.
  const discoverCtx: DiscoverContext | null =
    !ctx || loadError
      ? {
          ui,
          wallet: walletView,
          connect,
          now: tick ?? nowSeconds(),
          snap: null,
          notify,
          indexClient: runtime.indexClient,
        }
      : ctx;
  const chainReady = !!discoverCtx?.snap;
  // Demo-host hook: the style-exploration frames switch the built-in skin off to compare older directions.
  const skinOn = !(
    typeof window !== "undefined" && (window as unknown as { __fusionSkin?: string }).__fusionSkin === "off"
  );
  // The opened market's own verified read.
  const openedRead = tokenDetail.detail.status === "ready" ? tokenDetail.detail : undefined;
  const detailLive = openedRead?.live;
  const liveMarket = openedRead?.market;
  const publicRow = useMarketRow(
    deployment,
    detail?.token,
    summary.pages.flatMap((page) => page.rows),
  );
  const marketRow = publicRow.kind === "some" ? publicRow.value : undefined;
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
  const detailSymbol = liveMarket?.token.symbol ?? (detail ? shortAddress(detail.token) : undefined);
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
        t={t}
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
        onConnect={connect}
        connecting={connecting}
        onSwitchNetwork={switchNetwork}
      />
    ) : null;
  const retryDetail = () => startRefresh(refreshDetail);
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
  ) : // The address decides the page: a market link shows this market's loader before the chain read starts.
  !ctx && detail ? (
    <DetailReadState
      ui={ui}
      state={loadError ? { status: "failed", error: { code: "READ_FAILED" } } : { status: "loading" }}
      row={marketRow}
      onBack={closeDetail}
      onRetry={startRetry}
    />
  ) : !ctx || !detail ? (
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
    <div className="space-y-4">
      {detail && !invalidLink && launched.kind === "some" && same(launched.value, detail.token) ? (
        <LaunchCelebration
          t={t}
          ticker={detailSymbol ?? shortAddress(detail.token)}
          path={portfolioPath(detail.token, owner)}
          onClose={() => setLaunched(none())}
        />
      ) : null}
      <SectionBoundary t={t} section="portfolio" resetKey={pageKey}>
        {detailView}
      </SectionBoundary>
    </div>
  );

  const [moreOpen, setMoreOpen] = useState(false);
  // Discover stays a section of the home page: the nav link returns there and scrolls to it.
  // Scrolling uses CSS scroll-behavior (smooth, or instant under reduced motion) from BASE_CSS.
  const marketsRef = useRef<HTMLElement | null>(null);
  const goMarkets = () => {
    goTab("discover");
    setTimeout(() => marketsRef.current?.scrollIntoView({ block: "start" }), 0);
  };
  const shortcuts = useShortcuts({
    launch: () => {
      if (chainReady) goTab("launch");
    },
    markets: goMarkets,
    showScope,
    back: hasDetail ? closeDetail : undefined,
  });
  const sheetOpen = hasDetail && design.navStyle === "sheet";
  const onRootKeyDown = (event: { key: string }) => {
    if (event.key !== "Escape") return;
    if (moreOpen) setMoreOpen(false);
    else if (sheetOpen) closeDetail();
  };
  const onHome = tab === "discover" && !hasDetail;
  if (awaitingMarkets && !pageShown.current) return <ShellLoader t={t} />;
  // Pages other than Discover show a failed chain read in their own place.
  const chainFailed = !ctx && loadError;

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
      className="min-h-screen w-full bg-page text-white"
    >
      <style>{BASE_CSS + "\n" + BUTTON_CSS + "\n" + FUSION_MOTION_CSS}</style>
      {skinOn ? <style>{FUSION_CSS + "\n" + SWATCH_CSS}</style> : null}
      {skinOn ? <div data-hz-band="" aria-hidden="true" /> : null}
      <SectionBoundary t={t} section="ticker" resetKey={pageKey} inset>
        {design.ticker ? (
          <AssetTicker
            ui={ui}
            data={summary}
            open={chainReady ? (row) => openDetail(rowAddress(row), row.identity) : undefined}
          />
        ) : null}
      </SectionBoundary>
      <ShellNavigation
        t={t}
        homeStyle={design.navStyle === "home"}
        goTab={goTab}
        showScope={showScope}
        goMarkets={goMarkets}
        onHome={onHome}
        chainReady={chainReady}
        tab={tab}
        hasDetail={hasDetail}
        walletView={walletView}
        connect={connect}
        connecting={connecting}
        moreOpen={moreOpen}
        setMoreOpen={setMoreOpen}
        shortcutsOn={shortcuts.enabled}
        onShortcutHelp={() => shortcuts.setHelpOpen(true)}
      />
      <div
        data-fusion-slides="page"
        className="mx-auto w-full max-w-[1200px] space-y-4 px-3 pb-28 pt-4 sm:px-5 lg:pb-10 lg:pl-20 min-[1360px]:pl-5"
      >
        {/* Only a test deployment gives wallets its own RPC address. The live build never does. */}
        {wallet.localWalletRpc ? (
          <p role="note" className="text-xs text-neutral-400">
            {t("network.testFunds")}
          </p>
        ) : null}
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
        {discoverCtx && tab === "discover" && !(hasDetail && design.navStyle !== "sheet") ? (
          <div className="space-y-4 lg:space-y-6">
            <div className={cx(R_PANEL, "border border-white/[0.08] bg-panel")}>
              <SectionBoundary t={t} section="hero" inset>
                <Hero
                  ui={ui}
                  onLaunch={chainReady ? () => goTab("launch") : undefined}
                  connecting={!chainReady && !loadError}
                />
              </SectionBoundary>
              <SectionBoundary t={t} section="stats" inset>
                <AssetDiscoverStats
                  ui={ui}
                  data={summary}
                  read={totals}
                  onOpen={chainReady ? (token) => openDetail(token) : undefined}
                />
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
        ) : hasDetail && design.navStyle !== "sheet" ? (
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
      {shortcuts.helpOpen ? (
        <ShortcutHelp
          t={t}
          enabled={shortcuts.enabled}
          onEnabled={shortcuts.setEnabled}
          onClose={() => shortcuts.setHelpOpen(false)}
        />
      ) : null}
      {ctx && hasDetail && design.navStyle === "sheet" ? (
        <div className="fixed inset-0 z-[55] flex justify-end bg-black/60" onClick={closeDetail}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={detailSymbol}
            onClick={(event: { stopPropagation: () => void }) => event.stopPropagation()}
            className="h-full w-full max-w-[920px] overflow-y-auto border-l-2 border-white/80 bg-page p-3 sm:p-5"
            style={{
              animation: "h-sheet-in .28s cubic-bezier(.2,.8,.2,1) both",
            }}
          >
            <style>
              {"@keyframes h-sheet-in{from{transform:translateX(40px);opacity:0}to{transform:none;opacity:1}}"}
            </style>
            <div className="sticky top-0 z-10 -mx-3 mb-3 flex items-center justify-between border-b border-white/10 bg-page px-3 py-2 sm:-mx-5 sm:px-5">
              <span className="font-mono text-xs font-bold uppercase tracking-wider text-muted">{detailSymbol}</span>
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

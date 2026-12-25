"use client";
import { useEffect, useRef, useState } from "react";
import { Layers, Lock, Star, Wallet } from "lucide-react";
import { assetDeployment } from "../assetTable/deployment";
import { type Address, low, shortAddress } from "../core";
import type { DiscoverContext } from "../shell/context";
import { SectionBoundary } from "../shell/SectionBoundary";
import { readFusionStorage } from "../shell/storage";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { SecNo } from "../ui/SectionTitle";
import { ACCENT_TEXT, R_PANEL, TOOL_BTN } from "../ui/tokens";
import type { ViewMode } from "../ui/viewMode";
import { LegacyMarketList } from "./LegacyMarketList";
import { MarketList } from "./MarketList";
import { PortfolioView } from "./PortfolioView";
import { type Scope, SCOPES } from "./scope";
import { useFavorites } from "./useFavorites";
import { useQuickBuySettings } from "./useQuickBuySettings";

export function DiscoverView({
  ctx,
  onLaunch,
  sectionRef,
  marketScope,
}: {
  ctx: DiscoverContext;
  onLaunch: () => void;
  sectionRef?: { current: HTMLElement | null };
  marketScope?: { current: Scope };
}) {
  const { ui, snap, wallet } = ctx;
  const [requestedScope, setScope] = useState<Scope>(marketScope?.current ?? "all");
  const scope = requestedScope === "holdings" && !snap ? "all" : requestedScope;
  const [switchingAccount, setSwitchingAccount] = useState(false);
  useEffect(() => {
    if (marketScope) marketScope.current = requestedScope;
  }, [marketScope, requestedScope]);
  const [view, setViewState] = useState<ViewMode>(() => {
    try {
      return readFusionStorage("fusion.view") === "grid" ? "grid" : "list";
    } catch {
      return "list";
    }
  });
  const setView = (next: ViewMode) => {
    setViewState(next);
    try {
      window.localStorage.setItem("fusion.view", next);
    } catch {
      /* session only */
    }
  };
  const [qb, setQb] = useQuickBuySettings();
  const listRef = useRef<HTMLElement | null>(null);
  const [favs, toggleFavRaw] = useFavorites(wallet.isConnected ? wallet.address : undefined);
  // Starring needs a wallet; the first tap connects instead.
  const toggleFav = (token: Address) => (wallet.isConnected ? toggleFavRaw(token) : ctx.connect());
  const deployment = assetDeployment(ctx);

  const user = wallet.isConnected ? snap?.user : undefined;
  // Unified mode reads positions per market, so no holdings count is known for the scope chip.
  const myMarkets =
    !snap || deployment.kind === "some"
      ? undefined
      : snap.live
        ? snap.live.markets.filter((market) => (market.userShares ?? 0n) > 0n).length
        : user
          ? snap.indexes.filter((index) => (user.shares[low(index.token)] ?? 0n) > 0n).length
          : 0;
  const favoriteCount = favs.size;

  useEffect(() => {
    const onScope = (event: Event) => {
      const next = (event as CustomEvent<Scope>).detail;
      setScope(next);
      const el = listRef.current;
      if (el) window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 16, behavior: "smooth" });
    };
    window.addEventListener("fusion:scope", onScope);
    return () => window.removeEventListener("fusion:scope", onScope);
  }, []);
  const toolBtn = TOOL_BTN;
  const panel = cx(R_PANEL, "border border-white/[0.08] bg-[#0A0C0B]");
  const listProps = { favs, toggleFav, view, setView, qb, setQb, onLaunch };
  return (
    <div className={panel}>
      <section
        ref={(el: HTMLElement | null) => {
          listRef.current = el;
          if (sectionRef) sectionRef.current = el;
        }}
        id="markets"
        aria-labelledby="markets-title"
        className="scroll-mt-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-4">
          <h2 id="markets-title" className="text-base font-bold">
            <SecNo n={2} />
            {ui.t("discover.title")}
          </h2>
          {/* One row on phones: the decorative icons drop and padding tightens below `sm`; narrower than ~390px the row scrolls. */}
          <div
            role="group"
            aria-label={ui.t("discover.scopeLabel")}
            className="flex max-w-full gap-1 max-sm:w-full max-sm:overflow-x-auto max-sm:[scrollbar-width:none] sm:flex-wrap"
          >
            {SCOPES.map((id) => {
              const Icon = id === "all" ? Layers : id === "favorites" ? Star : Wallet;
              const needsWallet = id !== "all" && !wallet.isConnected;
              return (
                <button
                  key={id}
                  type="button"
                  disabled={id === "holdings" && !snap}
                  aria-pressed={scope === id}
                  onClick={() => setScope(id)}
                  className={cx(toolBtn, "max-sm:gap-1.5 max-sm:px-2", scope === id ? "" : "text-[#D4D4D4]")}
                >
                  <Icon
                    aria-hidden="true"
                    className={cx(
                      "h-3.5 w-3.5 max-sm:hidden",
                      id === "favorites" && favoriteCount ? "fill-current" : undefined,
                    )}
                  />
                  {ui.t(`discover.scope.${id}`)}
                  {id === "favorites" && favoriteCount ? <span className="font-bold">{favoriteCount}</span> : null}
                  {id === "holdings" && myMarkets ? <span className="font-bold">{myMarkets}</span> : null}
                  {needsWallet ? <Lock aria-hidden="true" className="h-3 w-3 opacity-70" /> : null}
                </button>
              );
            })}
          </div>
        </div>

        {scope !== "all" && wallet.isConnected && wallet.address && wallet.requestAccounts && (
          <div className="flex flex-wrap items-center gap-3 px-4 pt-3">
            {(wallet.accounts?.length ?? 0) > 1 && wallet.selectAccount ? (
              <select
                aria-label={ui.t("wallet.activeAccount")}
                value={wallet.address}
                disabled={switchingAccount}
                className="max-w-full bg-neutral-900 p-2 font-mono text-sm text-white"
                onChange={(event) => void wallet.selectAccount?.(event.target.value as Address)}
              >
                {wallet.accounts?.map((address) => (
                  <option key={address} value={address}>
                    {shortAddress(address)}
                  </option>
                ))}
              </select>
            ) : (
              <span title={wallet.address} className="font-mono text-sm">
                {shortAddress(wallet.address)}
              </span>
            )}
            <button
              type="button"
              className={toolBtn}
              disabled={switchingAccount}
              onClick={async () => {
                setSwitchingAccount(true);
                try {
                  await wallet.requestAccounts?.();
                } finally {
                  setSwitchingAccount(false);
                }
              }}
            >
              {ui.t("wallet.switchAccount")}
            </button>
          </div>
        )}
        <SectionBoundary t={ui.t} section={scope === "holdings" ? "holdings" : "market-list"} resetKey={scope} inset>
          {scope === "favorites" && !wallet.isConnected ? (
            <div className="mt-3 flex flex-col items-start gap-3 border-t border-white/[0.06] p-4">
              <Star aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
              <h3 className="text-lg font-black">{ui.t("favs.guestTitle")}</h3>
              <p className="text-sm leading-6 text-[#9BA19A]">{ui.t("favs.guestBody")}</p>
              <Button data-fusion-btn="primary" onClick={ctx.connect}>
                <Wallet aria-hidden="true" className="h-4 w-4" />
                {ui.t("favorites.connect")}
              </Button>
            </div>
          ) : scope === "holdings" ? (
            <div className="mt-3">
              {ctx.snap !== null && (
                <PortfolioView
                  ctx={ctx}
                  embedded
                  positionSource={deployment.kind === "some" ? "per-market" : "snapshot"}
                />
              )}
            </div>
          ) : deployment.kind === "some" ? (
            <MarketList ctx={ctx} {...listProps} deployment={deployment.value} scope={scope} />
          ) : (
            ctx.snap !== null && <LegacyMarketList ctx={ctx} {...listProps} scope={scope} />
          )}
        </SectionBoundary>
      </section>
    </div>
  );
}

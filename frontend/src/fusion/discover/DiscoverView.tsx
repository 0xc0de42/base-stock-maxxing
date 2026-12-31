"use client";
import { useEffect, useRef, useState } from "react";
import { Layers, Lock, Star, Wallet } from "lucide-react";
import { assetDeployment } from "../assetTable/deployment";
import { type Address, shortAddress } from "../core";
import type { DiscoverContext } from "../shell/context";
import { SectionBoundary } from "../shell/SectionBoundary";
import { readSaved, saveText } from "../shell/storage";
import { startWalletAction } from "../shell/walletAction";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { slide } from "../shell/slide";
import { ACCENT_TEXT, R_PANEL, SURFACE, TOOL_BTN } from "../ui/tokens";
import type { ViewMode } from "../ui/viewMode";
import { MarketList, scrollToStart } from "./MarketList";
import { PortfolioView } from "./PortfolioView";
import { type Scope, SCOPES } from "./scope";
import { useFavorites } from "./useFavorites";
import { useQuickBuySettings } from "./useQuickBuySettings";

const VIEW_KEY = "fusion.view";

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
  const requestAccounts = async () => {
    setSwitchingAccount(true);
    try {
      await wallet.requestAccounts?.();
    } finally {
      setSwitchingAccount(false);
    }
  };
  const selectAccount = (address: Address) =>
    startWalletAction("select-account", async () => wallet.selectAccount?.(address));
  useEffect(() => {
    if (marketScope) marketScope.current = requestedScope;
  }, [marketScope, requestedScope]);
  const [view, setViewState] = useState<ViewMode>(() => {
    const saved = readSaved(VIEW_KEY);
    return saved.kind === "some" && saved.value === "grid" ? "grid" : "list";
  });
  const setView = (next: ViewMode) => {
    setViewState(next);
    saveText(VIEW_KEY, next);
  };
  const [qb, setQb] = useQuickBuySettings();
  const listRef = useRef<HTMLElement | null>(null);
  const [favs, toggleFavRaw] = useFavorites(wallet.isConnected ? wallet.address : undefined);
  // Starring needs a wallet; the first tap connects instead.
  const toggleFav = (token: Address) => (wallet.isConnected ? toggleFavRaw(token) : ctx.connect());
  const deployment = assetDeployment(ctx);

  const favoriteCount = favs.size;

  /** The tab asked for last. A slide shows it a frame later. */
  const asked = useRef(scope);
  const showScope = (next: Scope, place: () => void) => {
    if (next === asked.current) return place();
    const direction = SCOPES.indexOf(next) > SCOPES.indexOf(asked.current) ? "forward" : "back";
    asked.current = next;
    slide("list", direction, () => {
      place();
      setScope(next);
    });
  };
  useEffect(() => {
    const onScope = (event: Event) => {
      showScope((event as CustomEvent<Scope>).detail, () => listRef.current?.scrollIntoView({ block: "start" }));
    };
    window.addEventListener("fusion:scope", onScope);
    return () => window.removeEventListener("fusion:scope", onScope);
  }, []);
  const chooseScope = (next: Scope) =>
    // Another tab is a shorter list, so it is shown from its start. All returns to where it was left.
    showScope(next, () => next !== "all" && scrollToStart(listRef.current));
  const toolBtn = TOOL_BTN;
  const panel = cx(R_PANEL, "border border-white/[0.08] bg-panel");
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
        {/* On desktop the title and tabs stay in view under the ticker, with the toolbar below them (MarketList), which starts at this
            row's height. Phones keep only the toolbar, so the list has room. */}
        <div
          data-fusion-slides="title"
          className={cx(
            "flex flex-wrap items-center justify-between gap-3 px-3 py-3 sm:px-4 lg:sticky lg:top-[var(--fusion-top,0px)] lg:z-20 lg:h-[60px] lg:flex-nowrap lg:py-0",
            SURFACE,
          )}
        >
          <h2 id="markets-title" className="text-xl font-bold">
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
                  onClick={() => chooseScope(id)}
                  className={cx(toolBtn, "max-sm:gap-1.5 max-sm:px-2", scope === id ? "" : "text-soft")}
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
                  {needsWallet ? <Lock aria-hidden="true" className="h-3 w-3 opacity-70" /> : null}
                </button>
              );
            })}
          </div>
        </div>

        <div data-fusion-slides="list">
          {scope !== "all" && wallet.isConnected && wallet.address && wallet.requestAccounts && (
            <div className="flex flex-wrap items-center gap-3 px-4 pt-3">
              {(wallet.accounts?.length ?? 0) > 1 && wallet.selectAccount ? (
                <select
                  aria-label={ui.t("wallet.activeAccount")}
                  value={wallet.address}
                  disabled={switchingAccount}
                  className="max-w-full bg-neutral-900 p-2 font-mono text-sm text-white"
                  onChange={(event) => selectAccount(event.target.value as Address)}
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
                onClick={() => startWalletAction("request-accounts", requestAccounts)}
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
                <p className="text-sm leading-6 text-muted">{ui.t("favs.guestBody")}</p>
                <Button data-fusion-btn="primary" onClick={ctx.connect}>
                  <Wallet aria-hidden="true" className="h-4 w-4" />
                  {ui.t("favorites.connect")}
                </Button>
              </div>
            ) : scope === "holdings" ? (
              <div className="mt-3">{ctx.snap !== null && <PortfolioView ctx={ctx} embedded />}</div>
            ) : (
              <MarketList ctx={ctx} {...listProps} deployment={deployment} scope={scope} />
            )}
          </SectionBoundary>
        </div>
      </section>
    </div>
  );
}

"use client";
import { useEffect, useState } from "react";
import { ArrowUp, Compass, Layers, Menu, Rocket, Send, Star, Twitter, Wallet } from "lucide-react";
import { shortAddress, type Tab } from "../core";
import { cx } from "../ui/classNames";
import { ACCENT_TEXT, R_CTRL } from "../ui/tokens";
import type { Ui, WalletView } from "./context";

/** Fusion's community channels for the side menu. A channel without an account yet has no button. */
const COMMUNITY_URLS: { x?: string; telegram?: string } = {};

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

export function ShellNavigation({
  t,
  homeStyle,
  goTab,
  goMarkets,
  onHome,
  chainReady,
  tab,
  hasDetail,
  walletView,
  connect,
  connecting,
  moreOpen,
  setMoreOpen,
}: {
  t: Ui["t"];
  homeStyle: boolean;
  goTab: (tab: Tab) => void;
  goMarkets: () => void;
  onHome: boolean;
  chainReady: boolean;
  tab: Tab;
  hasDetail: boolean;
  walletView: WalletView;
  connect: () => void;
  connecting: boolean;
  moreOpen: boolean;
  setMoreOpen: React.Dispatch<React.SetStateAction<boolean>>;
}) {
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
  const navItems: NavItem[] = [
    ...(homeStyle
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

  return (
    <>
      {" "}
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
    </>
  );
}

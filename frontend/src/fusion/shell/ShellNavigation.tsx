"use client";
import type { Scope } from "../discover/scope";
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
  /** Its keyboard shortcut, shown on the button while shortcuts are on. */
  shortcut?: string;
}

export function ShellNavigation({
  t,
  homeStyle,
  goTab,
  showScope,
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
  shortcutsOn,
  onShortcutHelp,
}: {
  t: Ui["t"];
  homeStyle: boolean;
  goTab: (tab: Tab) => void;
  showScope: (scope: Scope) => void;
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
  shortcutsOn: boolean;
  onShortcutHelp: () => void;
}) {
  const [showTop, setShowTop] = useState(false);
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
      shortcut: "M",
      label: t("nav.markets"),
      icon: Layers,
      onClick: goMarkets,
      current: onHome,
    },
    {
      key: "launch",
      shortcut: "L",
      label: t("hero.launch"),
      short: t("nav.launch"),
      icon: Rocket,
      disabled: !chainReady,
      onClick: () => goTab("launch"),
      current: tab === "launch" && !hasDetail,
    },
    {
      key: "favs",
      shortcut: "F",
      label: t("discover.scope.favorites"),
      icon: Star,
      onClick: () => showScope("favorites"),
    },
    {
      key: "wallet",
      shortcut: "H",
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
      {/* The rail starts under the ticker, level with the first panel, and stays there while scrolling.
          Its wrapper has no height, so it takes no room from the page. */}
      <div className="sticky top-[var(--fusion-top,0px)] z-50 hidden h-0 lg:block">
        <nav aria-label={t("side.label")} className="absolute left-4 top-4 flex flex-col items-center gap-2">
          <style>{"@keyframes h-side-in{from{opacity:0;transform:scale(.6)}to{opacity:1;transform:none}}"}</style>
          {[...navItems, ...linkItems, ...(showTop ? [topItem] : [])].map((item) => {
            const cls = cx(
              "relative grid h-12 w-12 place-items-center disabled:opacity-50 border-2 border-ink bg-accent text-ink",
              R_CTRL,
            );
            const shortcut = shortcutsOn ? item.shortcut : undefined;
            const inner = (
              <>
                <item.icon aria-hidden="true" className="h-5 w-5" />
                {item.dot ? (
                  <span
                    aria-hidden="true"
                    className="absolute right-1 top-1 h-2 w-2 rounded-full border border-ink bg-up"
                  />
                ) : null}
                {shortcut ? (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-0.5 right-1 font-mono text-micro font-black leading-none"
                  >
                    {shortcut}
                  </span>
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
                aria-keyshortcuts={shortcut}
                title={shortcut ? `${item.label} (${shortcut})` : item.label}
                disabled={item.disabled}
                aria-current={item.current ? "page" : undefined}
                onClick={item.onClick}
                className={cls}
              >
                {inner}
              </button>
            );
          })}
          <button
            type="button"
            onClick={onShortcutHelp}
            aria-label={t("keys.title")}
            title={t("keys.title")}
            className="mt-1 grid h-8 w-8 place-items-center border-2 border-white/15 font-mono text-sm font-bold text-muted hover:border-white/30 hover:text-white"
          >
            ?
          </button>
        </nav>
      </div>
      {/* Phones and tablets: a labelled bottom bar replaces the rail so it never covers content. */}
      <nav
        aria-label={t("nav.label")}
        data-fusion-bottom=""
        data-fusion-slides="bar"
        className="fixed inset-x-0 bottom-0 z-50 border-t-2 border-white/80 bg-panel pb-[env(safe-area-inset-bottom)] lg:hidden"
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
            className="absolute bottom-full right-2 mb-2 flex w-56 flex-col border-2 border-white/80 bg-panel p-1 shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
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
                  "relative flex h-[60px] w-full flex-col disabled:opacity-50 items-center justify-center gap-1 px-1 text-micro font-semibold leading-none",
                  item.current || item.expanded ? ACCENT_TEXT : "text-muted hover:text-white",
                )}
              >
                {item.current ? (
                  <span aria-hidden="true" className="absolute inset-x-3 top-0 h-[3px] bg-accent" />
                ) : null}
                <span className="relative">
                  <item.icon aria-hidden="true" className="h-5 w-5" />
                  {item.dot ? (
                    <span aria-hidden="true" className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-up" />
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

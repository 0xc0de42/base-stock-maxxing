"use client";
import { assertNever } from "@fusion/catalog-contracts";
import { h0Rows, type H0Row } from "../live/h0";
import { usePortfolioImages } from "../live/usePortfolioImages";
import type { Ctx } from "../shell/context";
import { TokenAvatar } from "../ui/TokenAvatar";
import { ACCENT_TEXT } from "../ui/tokens";
import { useAssets } from "../useClankerAssets";

const NEWS_COUNT = 10;

/** Product ticker contains only registered Fusion portfolios. */
export function TrendingNewsBar({ ctx }: { ctx: Ctx }) {
  const { ui } = ctx;
  const data = useAssets("", "recent", [], ctx.liveBackend, ctx.snap.live, NEWS_COUNT, ctx.quickBuy?.lastFill);
  const top = h0Rows(ctx.snap.live, [], data.stats, usePortfolioImages(ctx.snap.live)).sort((a, b) => (b.volume ?? -1) - (a.volume ?? -1)).slice(0, NEWS_COUNT);
  if (!top.length) return null;
  // Deposit portfolios have no trading price: show their labelled NAV per share instead.
  const value = ({ metrics, price }: H0Row) => {
    switch (metrics.basis) {
      case "deposit-nav":
        return <span title={ui.t("discover.navTitle")}><span className="text-[#9BA19A]">{ui.t("discover.navShare")}</span> {metrics.navPerShare}</span>;
      case "native-spot":
        return <span>{price == null ? "—" : `${ui.f.price(price)} ${ctx.snap.live?.quote.symbol ?? ""}`}</span>;
      default:
        return assertNever(metrics);
    }
  };
  return <div role="region" aria-label="Registered Fusion markets" className="flex overflow-x-auto border-b border-white/10 bg-black/40 py-2">
    {top.map((row, i) => { const { index, volume } = row; return <button type="button" key={index.token} onClick={() => ctx.open(index.token)}
      className="flex shrink-0 items-center gap-2 border-r border-white/10 px-4 font-mono text-xs hover:bg-white/[0.03]">
      <TokenAvatar seed={index.token} symbol={index.symbol} src={index.logoURI} size="xs" /><span className={ACCENT_TEXT}>#{i + 1} Fusion</span><span className="font-bold">{index.symbol}</span>
      {value(row)}
      <span className="text-[#9BA19A]">{ui.t("news.vol")} {volume == null ? "—" : `${ui.f.big(volume)} ${ctx.snap.live?.quote.symbol ?? ""}`}</span>
    </button>; })}
  </div>;
}

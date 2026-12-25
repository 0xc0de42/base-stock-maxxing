"use client";
import { assertNever } from "@fusion/catalog-contracts";
import { h0Rows, type H0Row } from "../live/h0";
import { usePortfolioImages } from "../live/usePortfolioImages";
import { usePortfolioStats } from "../live/usePortfolioStats";
import type { Ctx } from "../shell/context";
import { TokenAvatar } from "../ui/TokenAvatar";
import { NewsStrip } from "./NewsStrip";

const NEWS_COUNT = 10;

/** Product ticker contains only registered Fusion portfolios. */
export function TrendingNewsBar({ ctx }: { ctx: Ctx }) {
  const { ui } = ctx;
  const stats = usePortfolioStats(ctx.liveBackend, ctx.snap.live, ctx.quickBuy?.lastFill);
  const top = h0Rows(ctx.snap.live, [], stats, usePortfolioImages(ctx.snap.live))
    .sort((a, b) => (b.volume ?? -1) - (a.volume ?? -1))
    .slice(0, NEWS_COUNT);
  if (!top.length) return null;
  // Deposit portfolios have no trading price: show their labelled NAV per share instead.
  const value = ({ metrics, price }: H0Row) => {
    switch (metrics.basis) {
      case "deposit-nav":
        return (
          <span title={ui.t("discover.navTitle")}>
            <span className="text-[#9BA19A]">{ui.t("discover.navShare")}</span> {metrics.navPerShare}
          </span>
        );
      case "native-spot":
        return <span>{price == null ? "—" : `${ui.f.price(price)} ${ctx.snap.live?.quote.symbol ?? ""}`}</span>;
      default:
        return assertNever(metrics);
    }
  };
  return (
    <NewsStrip
      label="Registered Fusion markets"
      labels={{ updates: ui.t("news.updates") }}
      items={top.map((row) => {
        const { index, volume } = row;
        return {
          key: index.token,
          open: () => ctx.open(index.token),
          content: (
            <>
              <TokenAvatar seed={index.token} symbol={index.symbol} src={index.logoURI} size="xs" />
              <span>
                <span className="font-bold">{index.symbol}</span> launched
              </span>
              {value(row)}
              {volume == null ? null : (
                <span className="text-[#9BA19A]">
                  {ui.t("news.vol")} {ui.f.big(volume)} {ctx.snap.live?.quote.symbol ?? ""}
                </span>
              )}
            </>
          ),
        };
      })}
    />
  );
}

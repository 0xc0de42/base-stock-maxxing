"use client";
import { useState } from "react";
import { Field, Panel } from "./components";
import { ReviewedMarketAction, type MarketActionHost } from "./ReviewedMarketAction";
import type { LiveMarket } from "./types";
import { formatTokenAmount, parseTokenAmount, requireRaw } from "./units";

export function QuoteRedeemAction({ market, ...host }: MarketActionHost & { market: LiveMarket }) {
  const [shares, setShares] = useState("");
  const [slippage, setSlippage] = useState("1");
  return (
    <Panel title="Redeem to USDC">
      <ReviewedMarketAction
        {...host}
        vault={market.vault}
        prepare={(account) => {
          const bps = parseTokenAmount(slippage, 2);
          if (bps < 0n || bps > 2000n) throw new Error("Redemption slippage must be between 0% and 20%.");
          return host.backend.quoteAction(
            account,
            {
              kind: "redeemQuote",
              vault: market.vault,
              shares: requireRaw(parseTokenAmount(shares, market.token.decimals), "Shares"),
              minQuote: 0n,
            },
            Number(bps),
          );
        }}
      >
        <Field label={`Shares to redeem for USDC (${market.token.symbol})`} value={shares} onChange={setShares} />
        <p className="text-xs text-neutral-400">
          Available: {formatTokenAmount(market.userShares ?? 0n, market.token.decimals)} {market.token.symbol}
        </p>
        <Field label="USDC redemption slippage (%)" value={slippage} onChange={setSlippage} />
        <p className="text-xs text-neutral-400">
          Your proportional basket is sold for USDC. Review the minimum received before signing.
        </p>
      </ReviewedMarketAction>
    </Panel>
  );
}

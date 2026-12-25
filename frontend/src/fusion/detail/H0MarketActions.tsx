"use client";
import { useState } from "react";
import { BasketAndPoolActions } from "../live/BasketAndPoolActions";
import { QuoteRedeemAction } from "../live/QuoteRedeemAction";
import { RevenueMarketActions } from "../live/RevenueMarketActions";
import type { MarketActionHost } from "../live/ReviewedMarketAction";
import type { LiveMarket } from "../live/types";
import { UsdtMarketActions } from "../live/UsdtMarketActions";

export function H0MarketActions({ market, ...host }: MarketActionHost & { market: LiveMarket }) {
  const [opened, setOpened] = useState(false);
  return (
    <div className="space-y-3">
      <QuoteRedeemAction market={market} {...host} />
      <UsdtMarketActions market={market} {...host} />
      <details
        className="min-w-0"
        onToggle={(event) => {
          if (event.currentTarget.open) setOpened(true);
        }}
      >
        <summary className="cursor-pointer py-2 font-semibold">Basket, pool and revenue actions</summary>
        {opened && (
          <div className="mt-2 space-y-3">
            <BasketAndPoolActions market={market} {...host} />
            <RevenueMarketActions market={market} {...host} />
          </div>
        )}
      </details>
    </div>
  );
}

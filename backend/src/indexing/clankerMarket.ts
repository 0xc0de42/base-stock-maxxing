import { none, some, type AssetObservationContext, type AssetRow } from "@fusion/catalog-contracts";
import type { RankedToken } from "./trending.js";

/** Display the provider's USD series together. Its price is never used for
 * execution. Keep the checked USDC spot separately when both are available. */
export function withMarket(row: AssetRow, feed: RankedToken | undefined): AssetRow {
  if (!feed?.market) return row;
  const { market, fetchedAtMs } = feed;
  const context: AssetObservationContext = {
    source: "clanker",
    fetchedAtMs,
    measuredAtMs: none(),
    block: none(),
    derivation: { kind: "reported" },
  };
  const series = { currency: "USD", basis: "market-price", valuationMethod: "clanker-pool" } as const;
  const returns = { ...row.returns };
  if (market.priceUsd !== undefined) {
    for (const hours of [1, 24] as const) {
      const amount = hours === 1 ? market.change1h : market.change24h;
      if (amount !== undefined)
        returns[`${hours}h`] = {
          status: "available",
          context,
          value: {
            ...series,
            amount,
            unit: "percentage-points",
            windowHours: hours,
            coverage: "unknown",
            interval: none(),
          },
        };
    }
  }
  return {
    ...row,
    returns,
    metadata: {
      ...row.metadata,
      image: market.image ? some(market.image) : row.metadata.image,
      creator: market.admin ? some({ address: market.admin, role: "admin" }) : row.metadata.creator,
    },
    valuation:
      market.priceUsd === undefined
        ? row.valuation
        : {
            primary: { status: "available", context, value: { ...series, amount: market.priceUsd } },
            alternatives: row.valuation.primary.status === "available" ? [row.valuation.primary] : [],
          },
    supplyValue:
      market.marketCapUsd === undefined
        ? row.supplyValue
        : {
            status: "available",
            context,
            value: { currency: "USD", basis: "provider-reported-unknown-supply", amount: market.marketCapUsd },
          },
    volume24h:
      market.volume24hUsd === undefined
        ? row.volume24h
        : {
            status: "available",
            context,
            value: {
              currency: "USD",
              amount: market.volume24hUsd,
              venues: ["Clanker"],
              interval: { startMs: fetchedAtMs - 86_400_000, endMs: fetchedAtMs, coverage: "unknown" },
            },
          },
  };
}

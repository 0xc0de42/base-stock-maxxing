import { none, some, type Option } from "@fusion/catalog-contracts";
import { portfolioImageKey } from "./portfolioImages";
import { displayUnits, type AssetInfo, type IndexState } from "../core";
import type { MarketStats } from "./marketStats";
import type { LiveMarket, LiveSnapshot, TokenMeta } from "./types";
import { formatTokenAmount } from "./units";

export function tokenAmount(raw: bigint | undefined | null, token: Pick<TokenMeta, "decimals" | "symbol">) {
  return raw == null ? "—" : `${formatTokenAmount(raw, token.decimals)} ${token.symbol}`;
}

/** List figures are grouped and cut to a readable length; the sort keys keep the exact amounts. */
function listAmount(raw: bigint | undefined | null, token: Pick<TokenMeta, "decimals" | "symbol">, places: number) {
  return raw == null ? "—" : `${displayUnits(raw, token.decimals, places)} ${token.symbol}`;
}

export function marketMark(snapshot: LiveSnapshot, market: LiveMarket) {
  const mark = market.valuation;
  return mark?.block.hash === snapshot.block.hash && mark.block.number === snapshot.block.number ? mark : undefined;
}

export function totalBacking(snapshot: LiveSnapshot) {
  if (snapshot.warnings.length) return undefined;
  let total = 0n;
  for (const market of snapshot.markets) {
    const backing = marketMark(snapshot, market)?.backingQuote;
    if (backing === undefined) return undefined;
    total += backing;
  }
  return total;
}

export type H0Token = Pick<
  IndexState,
  "token" | "symbol" | "name" | "nameKey" | "logoURI" | "launchedAt" | "change" | "holders" | "vaultGrowth" | "spark"
> &
  Pick<AssetInfo, "version" | "launchVenue">;
export type H0Metrics =
  | {
      basis: "deposit-nav";
      navPerShare: string;
      backing: string;
      navPerShareQuote: Option<bigint>;
      backingQuote: Option<bigint>;
      quote: TokenMeta;
    }
  | { basis: "native-spot" };

export interface H0Row {
  metrics: H0Metrics;
  index: H0Token;
  market?: LiveMarket;
  price: number | null;
  mcap: number | null;
  volume: number | null;
  spot?: string;
  backing?: string;
}

export function h0Rows(
  snapshot: LiveSnapshot | undefined,
  catalog: AssetInfo[],
  stats?: Record<string, MarketStats>,
  images: Record<string, string> = {},
): H0Row[] {
  const rows: H0Row[] = [];
  if (snapshot) {
    const markets = [...snapshot.markets].sort((a, b) => b.launchBlock - a.launchBlock);
    for (const market of markets) {
      const mark = marketMark(snapshot, market);
      const deposit = market.issuanceModel === "deposit";
      const data = deposit ? undefined : stats?.[market.token.address.toLowerCase()];
      const enrichment = catalog.find(
        (asset) =>
          asset.address.toLowerCase() === market.token.address.toLowerCase() &&
          (asset.chainId === undefined || asset.chainId === snapshot.chainId),
      );
      rows.push({
        metrics: deposit
          ? {
              basis: "deposit-nav",
              navPerShare: listAmount(mark?.navQuote, snapshot.quote, 6),
              backing: listAmount(mark?.backingQuote, snapshot.quote, 2),
              navPerShareQuote: mark?.navQuote === undefined ? none() : some(mark.navQuote),
              backingQuote: mark?.backingQuote === undefined ? none() : some(mark.backingQuote),
              quote: snapshot.quote,
            }
          : { basis: "native-spot" },
        index: {
          token: market.token.address,
          symbol: market.token.symbol,
          name: market.token.name,
          logoURI: images[portfolioImageKey(snapshot.chainId, market)] ?? enrichment?.logoURI,
          version: enrichment?.version,
          launchVenue: market.issuanceModel === "deposit" ? undefined : market.venue,
          launchedAt: market.launchedAt ?? market.launchTimestamp ?? 0,
          change: data?.change == null ? undefined : data.change / 100,
        },
        market,
        price: data?.price ?? null,
        mcap: data?.supplyValue ?? null,
        volume: data?.volume ?? null,
        spot: data?.price == null ? tokenAmount(mark?.poolPriceQuote, snapshot.quote) : undefined,
        backing: listAmount(mark?.backingQuote, snapshot.quote, 2),
      });
    }
  }
  // Product discovery is exclusively the verified Fusion registry. Public
  // catalog candidates belong to the constituent picker, never this list.
  return rows;
}

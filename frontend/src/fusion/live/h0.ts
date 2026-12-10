import { portfolioImageKey } from "./portfolioImages";
import type { AssetInfo, IndexState } from "../core";
import type { MarketStats } from "./marketStats";
import type { LiveMarket, LiveSnapshot, TokenMeta } from "./types";
import { formatTokenAmount } from "./units";

export function tokenAmount(raw: bigint | undefined | null, token: Pick<TokenMeta, "decimals" | "symbol">) {
  return raw == null ? "—" : `${formatTokenAmount(raw, token.decimals)} ${token.symbol}`;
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

export type H0Token = Pick<IndexState, "token" | "symbol" | "name" | "nameKey" | "logoURI" | "launchedAt" | "change" | "holders" | "vaultGrowth" | "spark"> & Pick<AssetInfo, "version" | "launchVenue">;
interface H0Row {
  index: H0Token;
  market?: LiveMarket;
  price: number | null;
  mcap: number | null;
  volume: number | null;
  spot?: string;
  backing?: string;
}

export function h0Rows(snapshot: LiveSnapshot | undefined, catalog: AssetInfo[], stats?: Record<string, MarketStats>, images: Record<string, string> = {}): H0Row[] {
  const rows: H0Row[] = [];
  if (snapshot) {
    const markets = [...snapshot.markets].sort((a, b) => b.launchBlock - a.launchBlock);
    for (const market of markets) {
      const mark = marketMark(snapshot, market);
      const data = stats?.[market.token.address.toLowerCase()];
      const enrichment = catalog.find(asset => asset.address.toLowerCase() === market.token.address.toLowerCase() &&
        (asset.chainId === undefined || asset.chainId === snapshot.chainId));
      rows.push({
        index: { token: market.token.address, symbol: market.token.symbol, name: market.token.name,
          logoURI: images[portfolioImageKey(snapshot.chainId, market)] ?? enrichment?.logoURI, version: enrichment?.version, launchVenue: market.issuanceModel === "deposit" ? undefined : market.venue,
          launchedAt: market.launchedAt ?? market.launchTimestamp ?? 0, change: data?.change == null ? undefined : data.change / 100 },
        market, price: data?.price ?? null, mcap: data?.supplyValue ?? null, volume: data?.volume ?? null,
        spot: data?.price == null ? tokenAmount(mark?.poolPriceQuote, snapshot.quote) : undefined,
        backing: tokenAmount(mark?.backingQuote, snapshot.quote),
      });
    }
  }
  // Product discovery is exclusively the verified Fusion registry. Public
  // catalog candidates belong to the constituent picker, never this list.
  return rows;
}

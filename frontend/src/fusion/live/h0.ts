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

export type H0Token = Pick<IndexState, "token" | "symbol" | "name" | "nameKey" | "logoURI" | "launchedAt" | "change" | "holders" | "vaultGrowth" | "spark"> & Pick<AssetInfo, "version">;
interface H0Row {
  index: H0Token;
  market?: LiveMarket;
  price: number | null;
  mcap: number | null;
  volume: number | null;
  spot?: string;
  backing?: string;
}

export function h0Rows(snapshot: LiveSnapshot | undefined, catalog: AssetInfo[], stats?: Record<string, MarketStats>): H0Row[] {
  const rows: H0Row[] = [];
  const registryAddresses = new Set<string>();
  if (snapshot) {
    const markets = [...snapshot.markets].sort((a, b) => b.launchBlock - a.launchBlock);
    for (const market of markets) {
      const mark = marketMark(snapshot, market);
      const data = stats?.[market.token.address.toLowerCase()];
      registryAddresses.add(market.token.address.toLowerCase());
      rows.push({
        index: { token: market.token.address, symbol: market.token.symbol, name: market.token.name, launchedAt: market.launchedAt ?? 0, change: data?.change == null ? undefined : data.change / 100 },
        market, price: data?.price ?? null, mcap: data?.supplyValue ?? null, volume: data?.volume ?? null,
        spot: data?.price == null ? tokenAmount(mark?.poolPriceQuote, snapshot.quote) : undefined,
        backing: tokenAmount(mark?.backingQuote, snapshot.quote),
      });
    }
  }
  for (const asset of catalog) {
    if (registryAddresses.has(asset.address.toLowerCase())) continue;
    const data = stats?.[asset.address.toLowerCase()];
    const change = data?.change ?? asset.trending?.changes?.[3];
    rows.push({
      index: { token: asset.address, symbol: asset.symbol, name: asset.name ?? asset.symbol, logoURI: asset.logoURI, version: asset.version,
        launchedAt: asset.trending?.createdAt ? Date.parse(asset.trending.createdAt) / 1000 : 0,
        change: change == null ? undefined : change / 100 },
      price: asset.price ?? null, mcap: asset.marketCap ?? null, volume: asset.trending?.volume ?? null,
    });
  }
  return rows;
}

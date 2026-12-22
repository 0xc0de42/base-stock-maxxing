import { demoAddr, type DemoChain } from "../demo";
import { low, WAD, ZERO_ADDRESS, type IndexState } from "../core";
import type { BlockRef, LiveMarket, LiveSnapshot, TokenMeta } from "../live/types";
import type { AssetDeploymentScope } from "../assets/views";

const QUOTE_SCALE = 10n ** 6n;
const quoteUnits = (value: bigint) => value * QUOTE_SCALE / WAD;
export const PREVIEW_PORTFOLIO_SCOPE = {
  chainId: 31337, contracts: { factory: demoAddr(0xf0510) },
} satisfies AssetDeploymentScope;

/** A display projection of the fixed demo data, never a fetched chain snapshot.
 * Existing market components consume this contract without a provider or client. */
export function previewMarkets(chain: DemoChain, indexes: IndexState[]): LiveSnapshot {
  const block: BlockRef = { number: 1, hash: `0x${"0".repeat(63)}1`, timestamp: chain.now };
  const factory = PREVIEW_PORTFOLIO_SCOPE.contracts.factory;
  const quote: TokenMeta = { address: chain.factory.usd, decimals: 6, symbol: "USDC", name: "Preview USD Coin" };
  const markets: LiveMarket[] = indexes.map(index => {
    const assets = index.assets.map(address => {
      const asset = chain.assets[low(address)];
      if (!asset?.pool || asset.pool.asset <= 0n)
        throw new Error("The curated preview fixture requires a priced backing asset.");
      return asset;
    });
    const assetValuesQuote = assets.map((asset, position) => {
      const amount = index.collateral[position];
      if (!asset.pool || amount === undefined)
        throw new Error("The curated preview fixture has inconsistent collateral.");
      return amount * asset.pool.quote * QUOTE_SCALE / (asset.pool.asset * WAD);
    });
    const accumulationCash = quoteUnits(index.accCash);
    const retirementCash = quoteUnits(index.retCash);
    const pending = { creator: quoteUnits(index.pending.creator), accumulation: quoteUnits(index.pending.acc), retirement: quoteUnits(index.pending.ret) };
    const strategyCashQuote = accumulationCash + retirementCash + pending.accumulation + pending.retirement;
    const backingQuote = assetValuesQuote.reduce((sum, amount) => sum + amount, strategyCashQuote);
    if (index.outstanding <= 0n || index.pool.share <= 0n)
      throw new Error("The curated preview fixture requires issued shares and a sample pool.");
    return {
      venue: "clanker", issuanceModel: "deposit", factory,
      vault: index.vault, token: { address: index.token, decimals: 18, symbol: index.symbol, name: index.name },
      creator: index.creator, launchBlock: 1, launchedAt: index.launchedAt,
      assets: assets.map(asset => ({ address: asset.address, decimals: 18, symbol: asset.symbol, name: asset.name ?? asset.symbol })),
      collateral: [...index.collateral], routes: {},
      pool: { currency0: quote.address, currency1: index.token, fee: 0, tickSpacing: 1, hooks: ZERO_ADDRESS },
      maxSupply: index.maxSupply, outstanding: index.outstanding, inventory: index.inventory,
      creatorCredit: quoteUnits(index.creatorCredit), accumulationCash, retirementCash, pending,
      unclaimedRevenue: index.undispatched === null ? null : quoteUnits(index.undispatched),
      revenue: { denominator: 10_000, accumulation: index.cfg.accumulationBps, retirement: index.cfg.retirementBps,
        minStrategyQuote: quoteUnits(index.cfg.minStrategyQuote) },
      lastAccumulation: index.lastAcc, lastRetirement: index.lastRet,
      buyFeeBps: index.cfg.buyTaxBps, closed: index.closed, warnings: [],
      valuation: { basis: "registered-pool-spot", block: { ...block }, assetValuesQuote, strategyCashQuote, backingQuote,
        navQuote: backingQuote * WAD / index.outstanding,
        poolPriceQuote: index.pool.quote * QUOTE_SCALE / index.pool.share, warnings: [] },
    };
  });
  return { venue: "clanker", chainId: PREVIEW_PORTFOLIO_SCOPE.chainId, factory, block, quote, markets,
    issuanceModel: "deposit", registeredTokens: markets.map(market => market.token.address), warnings: [] };
}

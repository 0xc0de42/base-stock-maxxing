import { Contract, Interface } from "ethers";
import type { Backend, Snapshot } from "../core";
import type { Address, BlockRef, LiveMarket, LiveSnapshot, TokenMeta } from "../live/types";
import { INDEX_ERC20_ABI, INDEX_FACTORY_ABI } from "./abi";
import type { IndexClient } from "./client";
import type { IndexMarket } from "./types";
import { asAddress } from "../live/units";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const eventInterface = new Interface(INDEX_FACTORY_ABI);

/** Read-only compatibility projection for the original Fusion presentation.
 * No native liquidity price, fixed cap, inventory or reward income is invented.
 * Native-only fields are inert sentinels; issuanceModel selects index actions/details.
 */
export function indexLiveMarket(market: IndexMarket, launchBlock: number, launchedAt?: number): LiveMarket {
  const valued = market.backingUsdc !== undefined;
  return {
    metadataURI: market.metadataURI, issuanceModel: "deposit", venue: "clanker", vault: market.address,
    token: { address: market.address, name: market.name, symbol: market.symbol, decimals: 18 }, creator: market.creator,
    launchBlock, launchedAt, assets: market.holdings.map(h => h.token), collateral: market.holdings.map(h => h.amount),
    routes: Object.fromEntries(market.holdings.map(h => [h.token.address.toLowerCase(), h.route.kind === "v4" ? h.route.pools : []])),
    executionRoutes: Object.fromEntries(market.holdings.map(h => [h.token.address.toLowerCase(), h.route])),
    pool: { currency0: ZERO, currency1: ZERO, fee: 0, tickSpacing: 0, hooks: ZERO }, maxSupply: 0n,
    outstanding: market.supply, inventory: 0n, creatorCredit: 0n, accumulationCash: 0n, retirementCash: 0n,
    pending: { creator: 0n, accumulation: 0n, retirement: 0n }, unclaimedRevenue: null,
    revenue: { denominator: 0, accumulation: 0, retirement: 0, minStrategyQuote: 0n },
    lastAccumulation: 0, lastRetirement: 0, buyFeeBps: 0, closed: market.closed, userShares: market.userShares,
    warnings: [], valuation: {
      basis: valued ? "registered-pool-spot" : "unavailable", block: market.block,
      assetValuesQuote: market.holdings.map(h => h.valueUsdc), strategyCashQuote: 0n,
      backingQuote: market.backingUsdc,
      navQuote: valued && market.supply > 0n ? market.backingUsdc! * 10n ** 18n / market.supply : undefined,
      // NAV is not a secondary-market trading price.
      poolPriceQuote: undefined, warnings: [],
    },
  };
}

export type IndexHost = Backend & { load(account?: Address, signal?: AbortSignal, supplied?: BlockRef): Promise<Snapshot> };
export function indexOriginalHost(client: IndexClient, scope: string): IndexHost {
  const unavailable = (): never => { throw new Error("Use the reviewed deposit or redemption action for this portfolio."); };
  return {
    mode: "live",
    async load(account?: Address, signal?: AbortSignal, supplied?: BlockRef) {
      const block = supplied ?? await client.block(); await client.validate(block); signal?.throwIfAborted();
      const quote: TokenMeta = await client.token(client.manifest.settlementToken, block);
      const records = new Map<Address, number>();
      for (let from = client.manifest.deploymentBlock; from <= block.number; from += 2000) {
        signal?.throwIfAborted();
        const logs = await client.provider.getLogs({ address: client.manifest.contracts.factory, fromBlock: from,
          toBlock: Math.min(from + 1999, block.number), topics: [eventInterface.getEvent("PortfolioCreated")!.topicHash] });
        for (const log of logs) {
          const event = eventInterface.parseLog(log);
          if (event?.name === "PortfolioCreated") records.set(asAddress(event.args.vault), log.blockNumber);
        }
      }
      const launches = new Map<number, Promise<number | undefined>>();
      const timestamp = (number: number) => {
        let read = launches.get(number);
        if (!read) { read = client.provider.getBlock(number).then(b => b?.timestamp); launches.set(number, read); }
        return read;
      };
      const markets: LiveMarket[] = [], warnings: LiveSnapshot["warnings"] = [];
      const entries = [...records];
      for (let i = 0; i < entries.length; i += 4) {
        signal?.throwIfAborted();
        const batch = await Promise.allSettled(entries.slice(i, i + 4).map(async ([address, launchBlock]) =>
          indexLiveMarket(await client.market(address, account, block), launchBlock, await timestamp(launchBlock))));
        for (const result of batch) {
          if (result.status === "fulfilled") markets.push({ ...result.value, factory: client.manifest.contracts.factory });
          else warnings.push({ code: "MARKET_READ_FAILED", message: "A portfolio could not be verified at this block." });
        }
      }
      const [quoteBalance, nativeBalance] = account ? await Promise.all([
        new Contract(quote.address, INDEX_ERC20_ABI, client.provider).balanceOf(account, { blockTag: block.number }) as Promise<bigint>,
        client.provider.getBalance(account, block.number),
      ]) : [undefined, undefined];
      await client.unchanged(block); signal?.throwIfAborted();
      const live: LiveSnapshot = { issuanceModel: "deposit", venue: "clanker", chainId: client.manifest.chainId,
        factory: client.manifest.contracts.factory, block, quote, markets, account, quoteBalance, nativeBalance, warnings };
      return { mode: "live", live, scope, now: block.timestamp,
        factory: { address: live.factory, usd: quote.address, maxSupply: 0n, minimumLiquidity: 0n, identityReady: false, candidates: [] },
        assets: {}, indexes: [], user: null, dividendsLive: false, routerReady: false };
    },
    mineSalt: unavailable, predictToken: unavailable, mint: unavailable, redeem: unavailable,
    poolTrade: unavailable, claim: unavailable, observe: unavailable, accumulate: unavailable,
    retire: unavailable, forward: unavailable, dispatch: unavailable, create: unavailable,
  };
}

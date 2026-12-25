import { err, ok } from "@fusion/catalog-contracts";
import { hostRead, hostSnapshot, validHostIdentity, validHostAddress } from "../live/hostReads";
import { IndexReadCache } from "./readCache";
import { loadActivityKeys } from "../live/activity";
import type { Reader } from "../live/journal";
import { resumeTransactions } from "../live/recovery";
import { Contract, Interface } from "ethers";
import type { Backend, Snapshot } from "../core";
import type { Address, BlockRef, LiveMarket, LiveSnapshot, TokenMeta } from "../live/types";
import { INDEX_ERC20_ABI, INDEX_FACTORY_ABI } from "./abi";
import type { IndexClient } from "./client";
import type { IndexMarket } from "./types";
import { asAddress, hashValue } from "../live/units";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const eventInterface = new Interface(INDEX_FACTORY_ABI);

/** Read-only compatibility projection for the original Fusion presentation.
 * No native liquidity price, fixed cap, inventory or reward income is invented.
 * Native-only fields are inert sentinels; issuanceModel selects index actions/details.
 */
export function indexLiveMarket(market: IndexMarket, launchBlock: number, launchedAt?: number): LiveMarket {
  const valued = market.backingUsdc !== undefined;
  return {
    metadataURI: market.metadataURI,
    issuanceModel: "deposit",
    venue: "clanker",
    vault: market.address,
    token: { address: market.address, name: market.name, symbol: market.symbol, decimals: 18 },
    creator: market.creator,
    launchBlock,
    launchedAt,
    assets: market.holdings.map((h) => h.token),
    collateral: market.holdings.map((h) => h.amount),
    routes: Object.fromEntries(
      market.holdings.map((h) => [h.token.address.toLowerCase(), h.route.kind === "v4" ? h.route.pools : []]),
    ),
    executionRoutes: Object.fromEntries(
      market.holdings.flatMap((h) =>
        h.route.kind === "v3" || h.route.kind === "v4" ? [[h.token.address.toLowerCase(), h.route]] : [],
      ),
    ),
    pool: { currency0: ZERO, currency1: ZERO, fee: 0, tickSpacing: 0, hooks: ZERO },
    maxSupply: 0n,
    outstanding: market.supply,
    inventory: 0n,
    creatorCredit: 0n,
    accumulationCash: 0n,
    retirementCash: 0n,
    pending: { creator: 0n, accumulation: 0n, retirement: 0n },
    unclaimedRevenue: null,
    revenue: { denominator: 0, accumulation: 0, retirement: 0, minStrategyQuote: 0n },
    lastAccumulation: 0,
    lastRetirement: 0,
    buyFeeBps: 0,
    closed: market.closed,
    userShares: market.userShares,
    warnings: [],
    valuation: {
      basis: valued ? "registered-pool-spot" : "unavailable",
      block: market.block,
      assetValuesQuote: market.holdings.map((h) => h.valueUsdc),
      strategyCashQuote: market.cashUsdc ?? 0n,
      backingQuote: market.backingUsdc,
      navQuote: valued && market.supply > 0n ? (market.backingUsdc! * 10n ** 18n) / market.supply : undefined,
      // NAV is not a secondary-market trading price.
      poolPriceQuote: undefined,
      warnings: [],
    },
  };
}

export type IndexHost = Backend & {
  load(account?: Address, signal?: AbortSignal, supplied?: BlockRef): Promise<Snapshot>;
};
export function indexOriginalHost(client: IndexClient, scope: string, nativeReaders: Reader[] = []): IndexHost {
  const unavailable = (): never => {
    throw new Error("Use the reviewed deposit or redemption action for this portfolio.");
  };
  const snapshots = new IndexReadCache<Snapshot>(4);
  const read = async (account: Address | undefined, block: BlockRef): Promise<Snapshot> => {
    const quote: TokenMeta = await client.token(client.manifest.settlementToken, block);
    const records = new Map<Address, number>();
    for (let from = client.manifest.deploymentBlock; from <= block.number; from += 2000) {
      const logs = await client.provider.getLogs({
        address: client.manifest.contracts.factory,
        fromBlock: from,
        toBlock: Math.min(from + 1999, block.number),
        topics: [eventInterface.getEvent("PortfolioCreated")!.topicHash],
      });
      for (const log of logs) {
        const event = eventInterface.parseLog(log);
        if (event?.name === "PortfolioCreated") records.set(asAddress(event.args.vault), log.blockNumber);
      }
    }
    const launches = new Map<number, Promise<number | undefined>>();
    const timestamp = (number: number) => {
      let read = launches.get(number);
      if (!read) {
        read = client.provider.getBlock(number).then((b) => b?.timestamp);
        launches.set(number, read);
      }
      return read;
    };
    const markets: LiveMarket[] = [],
      warnings: LiveSnapshot["warnings"] = [];
    const entries = [...records];
    for (let i = 0; i < entries.length; i += 4) {
      const batch = await Promise.allSettled(
        entries
          .slice(i, i + 4)
          .map(async ([address, launchBlock]) =>
            indexLiveMarket(await client.market(address, account, block), launchBlock, await timestamp(launchBlock)),
          ),
      );
      for (const result of batch) {
        if (result.status === "fulfilled")
          markets.push({ ...result.value, factory: client.manifest.contracts.factory });
        else warnings.push({ code: "MARKET_READ_FAILED", message: "A portfolio could not be verified at this block." });
      }
    }
    const [quoteBalance, nativeBalance] = account
      ? await Promise.all([
          new Contract(quote.address, INDEX_ERC20_ABI, client.provider).balanceOf(account, {
            blockTag: block.number,
          }) as Promise<bigint>,
          client.provider.getBalance(account, block.number),
        ])
      : [undefined, undefined];
    await client.unchanged(block);
    const live: LiveSnapshot = {
      issuanceModel: "deposit",
      venue: "clanker",
      chainId: client.manifest.chainId,
      factory: client.manifest.contracts.factory,
      block,
      quote,
      markets,
      account,
      quoteBalance,
      nativeBalance,
      warnings,
    };
    return {
      mode: "live",
      live,
      scope,
      now: block.timestamp,
      factory: {
        address: live.factory,
        usd: quote.address,
        maxSupply: 0n,
        minimumLiquidity: 0n,
        identityReady: false,
        candidates: [],
      },
      assets: {},
      indexes: [],
      user: null,
      dividendsLive: false,
      routerReady: false,
    };
  };
  return {
    mode: "live",
    resumeTransactions(account) {
      resumeTransactions(client, account);
    },
    async loadShell(account, signal) {
      if (account !== undefined && !validHostAddress(account))
        return err({ code: "INVALID_IDENTITY", message: "Invalid wallet address." });
      return hostRead(signal, async () => {
        const block = await client.block();
        signal?.throwIfAborted();
        await client.validate(block);
        signal?.throwIfAborted();
        const quote = await client.token(client.manifest.settlementToken, block);
        const [quoteBalance, nativeBalance] = account
          ? await Promise.all([
              new Contract(quote.address, INDEX_ERC20_ABI, client.provider).balanceOf(account, {
                blockTag: block.number,
              }) as Promise<bigint>,
              client.provider.getBalance(account, block.number),
            ])
          : [undefined, undefined];
        await client.unchanged(block);
        const activityKeys = await loadActivityKeys([client, ...nativeReaders], account);
        return ok(
          hostSnapshot(
            {
              activityKeys,
              issuanceModel: "deposit",
              venue: "clanker",
              chainId: client.manifest.chainId,
              factory: client.manifest.contracts.factory,
              block,
              quote,
              markets: [],
              account,
              quoteBalance,
              nativeBalance,
              warnings: [],
            },
            scope,
            0n,
          ),
        );
      });
    },
    async loadTokenSnapshot(identity, account, signal) {
      if (
        !validHostIdentity(identity, client.manifest.chainId) ||
        (account !== undefined && !validHostAddress(account))
      )
        return err({ code: "INVALID_IDENTITY", message: "Token or wallet identity does not match this deployment." });
      return hostRead(signal, async () => {
        const block = await client.block();
        signal?.throwIfAborted();
        await client.validate(block);
        signal?.throwIfAborted();
        const address = asAddress(identity.address);
        const registered = await new Contract(
          client.manifest.contracts.factory,
          INDEX_FACTORY_ABI,
          client.provider,
        ).isVault(address, { blockTag: block.number });
        if (!registered) {
          await client.unchanged(block);
          return err({ code: "NOT_FOUND", message: "Token is not registered with this factory." });
        }
        const quote = await client.token(client.manifest.settlementToken, block);
        const market = {
          ...indexLiveMarket(await client.market(address, account, block), 0),
          factory: client.manifest.contracts.factory,
        };
        const [quoteBalance, nativeBalance] = account
          ? await Promise.all([
              new Contract(quote.address, INDEX_ERC20_ABI, client.provider).balanceOf(account, {
                blockTag: block.number,
              }) as Promise<bigint>,
              client.provider.getBalance(account, block.number),
            ])
          : [undefined, undefined];
        await client.unchanged(block);
        return ok(
          hostSnapshot(
            {
              issuanceModel: "deposit",
              venue: "clanker",
              chainId: client.manifest.chainId,
              factory: client.manifest.contracts.factory,
              block,
              quote,
              markets: [market],
              account,
              quoteBalance,
              nativeBalance,
              warnings: [],
            },
            scope,
            0n,
          ),
        );
      });
    },
    async load(account?: Address, signal?: AbortSignal, supplied?: BlockRef) {
      const block = supplied ?? (await client.block());
      await client.validate(block);
      signal?.throwIfAborted();
      const key = hashValue([client.manifest, block.number, block.hash, account?.toLowerCase()]);
      // A caller's cancellation never aborts work shared by another subscriber.
      const snapshot = await snapshots.read(
        key,
        () => read(account, block),
        (snapshot) =>
          snapshot.live !== undefined &&
          snapshot.live.warnings.length === 0 &&
          snapshot.live.markets.every(
            (market) => market.valuation?.backingQuote !== undefined && market.launchedAt !== undefined,
          ),
      );
      await client.unchanged(block);
      signal?.throwIfAborted();
      if (!snapshot.live || !account) return snapshot;
      const activityKeys = await loadActivityKeys([client], account);
      return { ...snapshot, live: { ...snapshot.live, activityKeys } };
    },
    mineSalt: unavailable,
    predictToken: unavailable,
    mint: unavailable,
    redeem: unavailable,
    poolTrade: unavailable,
    claim: unavailable,
    observe: unavailable,
    accumulate: unavailable,
    retire: unavailable,
    forward: unavailable,
    dispatch: unavailable,
    create: unavailable,
  };
}

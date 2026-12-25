import { err, ok } from "@fusion/catalog-contracts";
import { hostRead, hostSnapshot, validHostIdentity, validHostAddress } from "../live/hostReads";
import { loadActivityKeys } from "../live/activity";
import type { Reader } from "../live/journal";
import { resumeTransactions } from "../live/recovery";
import { Contract } from "ethers";
import type { Backend } from "../core";
import type { Address, LiveMarket } from "../live/types";
import { INDEX_ERC20_ABI, INDEX_FACTORY_ABI } from "./abi";
import type { IndexClient } from "./client";
import type { IndexMarket } from "./types";
import { asAddress } from "../live/units";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;

/** Read-only compatibility projection for the original Fusion presentation.
 * No native liquidity price, fixed cap, inventory or reward income is invented.
 * Native-only fields are inert sentinels; issuanceModel selects index actions/details.
 */
export function indexLiveMarket(market: IndexMarket, launchBlock: number, launchedAt?: number): LiveMarket {
  const { backingUsdc } = market;
  const valued = backingUsdc !== undefined;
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
      backingQuote: backingUsdc,
      navQuote: valued && market.supply > 0n ? (backingUsdc * 10n ** 18n) / market.supply : undefined,
      // NAV is not a secondary-market trading price.
      poolPriceQuote: undefined,
      warnings: [],
    },
  };
}

export function indexOriginalHost(client: IndexClient, scope: string, earlier: Reader[] = []): Backend {
  return {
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
        const activityKeys = await loadActivityKeys([client, ...earlier], account);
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
  };
}

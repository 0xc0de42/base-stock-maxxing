import { AbiCoder, Contract, getAddress, keccak256, toBeHex, ZeroAddress, type AbstractProvider } from "ethers";
import baseRoute from "../../../config/base-usdt-route.json";
import { BASE_CHAIN_ID } from "../../config/constants";
import type {
  Address,
  BlockRef,
  DeploymentManifest,
  ExecutionRoute,
  LiveMarket,
  PoolKey,
  ReadinessIssue,
  TokenMeta,
} from "./types";

import {
  validKey,
  BASE_POOL_MANAGER,
  readV4SpotStates,
  spotRatioForRoute,
  storedV3Spot,
  v3RatioTo,
  multiply,
  type SpotRatio,
  type V4SpotState,
} from "../../../../packages/fusion-read/src/spot";
export {
  BASE_POOL_MANAGER,
  V4_EXTSLOAD_ABI,
  poolIdOf,
  v4PoolStateSlots,
  readV4SpotStates,
  spotRatioForRoute,
  storedV3Spot,
} from "../../../../packages/fusion-read/src/spot";
export type { SpotRatio, V4SpotState } from "../../../../packages/fusion-read/src/spot";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const BASE_WETH = "0x4200000000000000000000000000000000000006";
const V3_FACTORY_ABI = ["function getPool(address,address,uint24) view returns(address)"];
export interface SpotValuation {
  basis: "v4-spot" | "registered-pool-spot" | "recursive-backing" | "unavailable";
  block: BlockRef;
  /** All amounts are raw settlement-token units, not USD. */
  assetValuesQuote: Array<bigint | undefined>;
  strategyCashQuote: bigint;
  backingQuote?: bigint;
  /** Raw settlement units per ONE whole share (10^shareDecimals). */
  navQuote?: bigint;
  /** Pool spot mark per ONE whole share, excluding fees and price impact. */
  poolPriceQuote?: bigint;
  warnings: ReadinessIssue[];
}

export {
  MARKET_BRIDGE_FEES,
  bridgeSpot,
  registeredLaunchSpot,
} from "../../../../packages/fusion-read/src/registeredSpot";

/**
 * Spot mark of recorded backing, including already-held strategy cash and its
 * pending split. It is not a redemption estimate, oracle, USD feed or price limit.
 */
export async function readSpotValuation(
  provider: AbstractProvider,
  manifest: DeploymentManifest,
  quote: TokenMeta,
  market: LiveMarket,
  block: BlockRef,
  registryTokens: ReadonlySet<string> = new Set(),
  registeredSpot?: (token: Address) => Promise<SpotRatio | undefined>,
): Promise<SpotValuation> {
  const warnings: ReadinessIssue[] = [
    {
      code: "SPOT_MARK_ONLY",
      message:
        "Pool spot marks exclude trading fees, price impact and execution limits; they are not trade or redemption quotes.",
    },
  ];
  const strategyCashQuote =
    market.accumulationCash + market.retirementCash + market.pending.accumulation + market.pending.retirement;
  const result: SpotValuation = {
    basis: "v4-spot",
    block: { ...block },
    strategyCashQuote,
    assetValuesQuote: market.assets.map(() => undefined),
    warnings,
  };
  const fail = (code: string, message: string) => {
    result.basis = "unavailable";
    warnings.push({ code, message });
    return result;
  };
  if (
    !same(quote.address, manifest.settlementToken) ||
    market.assets.length !== market.collateral.length ||
    market.assets.length > 10 ||
    market.outstanding < 0n ||
    strategyCashQuote < 0n ||
    market.collateral.some((x) => x < 0n) ||
    !Number.isInteger(market.token.decimals) ||
    market.token.decimals < 0 ||
    market.token.decimals > 36
  ) {
    return fail(
      "INVALID_VALUATION_INPUT",
      "Backing or settlement-token inputs are inconsistent; no valuation was produced.",
    );
  }
  const keys: PoolKey[] = [];
  for (const asset of market.assets) {
    if (registryTokens.has(asset.address.toLowerCase())) continue;
    const route = market.routes[asset.address.toLowerCase()] ?? [];
    if (route.length <= 3)
      for (const key of route) {
        try {
          keys.push(validKey(key));
        } catch {
          /* This asset remains unpriced below. */
        }
      }
  }
  try {
    keys.push(validKey(market.pool));
  } catch {
    /* Native pool mark remains unavailable. */
  }
  let states = new Map<string, V4SpotState | undefined>();
  const manager = manifest.native.poolManager ?? manifest.native.manager;
  try {
    if ((await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) {
      return fail("VALUATION_CHAIN_MISMATCH", "RPC chain does not match the deployment; no valuation was produced.");
    }
  } catch {
    return fail("VALUATION_CHAIN_UNAVAILABLE", "RPC chain could not be verified; no valuation was produced.");
  }
  try {
    if (!manager || (manifest.chainId === BASE_CHAIN_ID && !same(manager, BASE_POOL_MANAGER)))
      throw new Error("PoolManager is not the configured supported deployment");
    states = await readV4SpotStates(provider, manager, keys, block);
  } catch {
    warnings.push({
      code: "POOL_STATE_UNAVAILABLE",
      message: "Pool spot state could not be read from the configured V4 PoolManager at this block.",
    });
  }
  await Promise.all(
    market.assets.map(async (asset, i) => {
      const amount = market.collateral[i];
      if (amount === 0n || same(asset.address, quote.address)) {
        result.assetValuesQuote[i] = amount;
        return;
      }
      if (registryTokens.has(asset.address.toLowerCase())) return;
      const path = market.routes[asset.address.toLowerCase()] ?? [];
      let ratio = spotRatioForRoute(quote.address, asset.address, path, states);
      const typed = market.executionRoutes?.[asset.address.toLowerCase()];
      if (
        typed?.kind === "v3" &&
        same(typed.tokens[0], quote.address) &&
        same(typed.tokens[typed.tokens.length - 1], asset.address)
      ) {
        ratio = await storedV3Spot(provider, typed, block).catch(() => undefined);
        if (ratio) result.basis = "registered-pool-spot";
      }
      if ((!typed || (typed.kind === "v4" && typed.pools.length === 0)) && !path.length && registeredSpot) {
        ratio = await registeredSpot(asset.address).catch(() => undefined);
        if (ratio) result.basis = "registered-pool-spot";
      }
      if (ratio) result.assetValuesQuote[i] = (amount * ratio.denominator) / ratio.numerator;
      else
        warnings.push({
          code: "ASSET_PRICE_UNAVAILABLE",
          message: `${asset.symbol}: no complete price path with readable active liquidity at this block.`,
        });
    }),
  );
  if (result.assetValuesQuote.every((x) => x !== undefined)) {
    result.backingQuote = result.assetValuesQuote.reduce<bigint>((sum, x) => sum + x!, strategyCashQuote);
    if (market.outstanding > 0n)
      result.navQuote = (result.backingQuote * 10n ** BigInt(market.token.decimals)) / market.outstanding;
  }
  const poolRatio = spotRatioForRoute(market.token.address, quote.address, [market.pool], states);
  if (poolRatio)
    result.poolPriceQuote = (10n ** BigInt(market.token.decimals) * poolRatio.numerator) / poolRatio.denominator;
  else
    warnings.push({
      code: "NATIVE_SPOT_UNAVAILABLE",
      message: "The native share pool has no readable active liquidity for a current spot mark.",
    });
  if ((market.unclaimedRevenue ?? 0n) > 0n)
    warnings.push({
      code: "UNCLAIMED_FEES_EXCLUDED",
      message:
        "Native fees not yet delivered to the vault are excluded from backing until their actual treasury split is recorded.",
    });
  try {
    const settledBlock = await provider.getBlock(block.number);
    if (!settledBlock?.hash || !same(settledBlock.hash, block.hash)) throw new Error("Block changed");
  } catch {
    result.basis = "unavailable";
    result.assetValuesQuote = market.assets.map(() => undefined);
    delete result.backingQuote;
    delete result.navQuote;
    delete result.poolPriceQuote;
    warnings.push({
      code: "VALUATION_BLOCK_UNAVAILABLE",
      message: "The snapshot block could not be confirmed; refresh before displaying spot marks.",
    });
  }
  return result;
}

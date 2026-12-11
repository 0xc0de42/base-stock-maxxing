import { Contract, ZeroAddress, type AbstractProvider } from "ethers";
import type { Address, BlockRef, PoolKey } from "./types";
import { v3RatioTo, spotRatioForRoute, multiply, type SpotRatio, type V4SpotState } from "./spot";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const BASE_WETH = "0x4200000000000000000000000000000000000006";
const V3_FACTORY_ABI = ["function getPool(address,address,uint24) view returns(address)"];
const baseRoute = {usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", v3Factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD"};
export const MARKET_BRIDGE_FEES = [500, 3000, 100, 10000] as const;

export async function bridgeSpot(provider: AbstractProvider, quote: Address, output: Address, block: BlockRef,
  fees: readonly number[]) {
  if (!same(quote, baseRoute.usdc)) return undefined;
  const factory = new Contract(baseRoute.v3Factory, V3_FACTORY_ABI, provider);
  for (const fee of fees) {
    const bridge = await factory.getPool(quote, output, fee, { blockTag: block.number });
    if (same(bridge, ZeroAddress)) continue;
    const leg = await v3RatioTo(provider, bridge, output, block);
    if (same(leg.input, quote)) return leg.ratio;
  }
  return undefined;
}

/** Raw asset units per raw settlement unit. Registered launch pools and the canonical
 * Base USDC/WETH 0.05% bridge supply marks only. Neither creates an executor route. */
export async function registeredLaunchSpot(provider: AbstractProvider, quote: Address, token: Address, block: BlockRef,
  legacyPool: Address | undefined, pricingPool: PoolKey | undefined, states: Map<string, V4SpotState | undefined>,
  displayBridge?: (output: Address) => Promise<SpotRatio | undefined>) {
  let input: Address, ratio: SpotRatio | undefined;
  if (legacyPool) {
    ({ input, ratio } = await v3RatioTo(provider, legacyPool, token, block));
  } else if (pricingPool) {
    input = same(token, pricingPool.currency1) ? pricingPool.currency0 : pricingPool.currency1;
    ratio = spotRatioForRoute(input, token, [pricingPool], states);
    // WETH deposits and withdrawals preserve wei one for one.
    if (same(input, ZeroAddress)) input = BASE_WETH;
  } else return undefined;
  if (!ratio || same(input, quote)) return ratio;
  const leg = displayBridge ? await displayBridge(input)
    : same(input, BASE_WETH) ? await bridgeSpot(provider, quote, input, block, [500]) : undefined;
  return leg && multiply(leg, ratio.numerator, ratio.denominator);
}

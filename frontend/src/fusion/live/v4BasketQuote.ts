import { Contract, type AbstractProvider } from "ethers";
import { parseExecutionRoute } from "./executionRoutes";
import { BASE_POOL_MANAGER } from "./valuation";
import { sameAddress } from "./units";
import type { Address, BlockRef, PoolKey } from "./types";

// Canonical Base deployment and IV4Quoter. See Uniswap v4 deployment registry.
export const BASE_V4_QUOTER = "0x0d5e0f971ed27fbff6c2837bf31316121532048d";
export const V4_BASKET_QUOTER_ABI = [
  "function poolManager() view returns(address)",
  "function quoteExactOutput((address exactCurrency,(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 exactAmount)) returns(uint256 amountIn,uint256 gasEstimate)",
] as const;

/** Quote the whole V4 path with fees and price impact at the same pinned block. */
export async function quoteV4BasketExactOutput(provider: AbstractProvider, input: Address, output: Address,
  pools: PoolKey[], amountOut: bigint, block: BlockRef): Promise<bigint> {
  if (amountOut <= 0n || amountOut >= 1n << 127n) throw new Error("Invalid V4 basket output amount.");
  parseExecutionRoute({kind:"v4",pools});
  if (sameAddress(input,output) && pools.length === 0) return amountOut;
  if (!pools.length) throw new Error("Missing V4 basket path.");
  const network = await provider.getNetwork();
  if (![8453n,31337n].includes(network.chainId)) throw new Error("V4 basket quotes require Base or its fork.");
  if ((await provider.getBlock(block.number))?.hash !== block.hash) throw new Error("Basket quote block changed.");
  let current = input;
  const seen = new Set([input.toLowerCase()]);
  const path = pools.map(pool => {
    const next = sameAddress(current,pool.currency0) ? pool.currency1 : sameAddress(current,pool.currency1) ? pool.currency0 : undefined;
    if (!next || seen.has(next.toLowerCase())) throw new Error("Disconnected or cyclic V4 basket path.");
    const leg = { intermediateCurrency:current, fee:pool.fee, tickSpacing:pool.tickSpacing, hooks:pool.hooks, hookData:"0x" };
    current = next; seen.add(current.toLowerCase());
    return leg;
  });
  if (!sameAddress(current,output)) throw new Error("V4 path does not reach the basket asset.");
  const quoter = new Contract(BASE_V4_QUOTER,V4_BASKET_QUOTER_ABI,provider), at={blockTag:block.number};
  if (!sameAddress(await quoter.poolManager(at),BASE_POOL_MANAGER)) throw new Error("Unexpected V4 quoter manager.");
  const result = await quoter.quoteExactOutput.staticCall({exactCurrency:output,path,exactAmount:amountOut},at);
  if (typeof result.amountIn !== "bigint" || result.amountIn <= 0n || result.amountIn >= 1n << 127n) throw new Error("Invalid V4 basket quote.");
  if ((await provider.getBlock(block.number))?.hash !== block.hash) throw new Error("Basket quote block changed.");
  return result.amountIn;
}

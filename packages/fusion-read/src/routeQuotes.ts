import { Contract, solidityPacked, type AbstractProvider } from "ethers";
import { parseExecutionRoute } from "./executionRoutes";
import { BASE_POOL_MANAGER } from "./spot";
import { asAddress, sameAddress } from "./readAddress";
import { MARKET_BRIDGE_FEES } from "./registeredSpot";
import type { Address, BlockRef, ExecutionRoute, PoolKey } from "./types";

export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BASE_V3_FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
export const BASKET_WETH = asAddress("0x4200000000000000000000000000000000000006");
export const BASKET_V3_QUOTER = asAddress("0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a");
type V3Route = Extract<ExecutionRoute, { kind: "v3" }>;
export const V3_BASKET_QUOTER_ABI = [
  "function factory() view returns(address)",
  "function WETH9() view returns(address)",
  "function quoteExactOutput(bytes,uint256) returns(uint256 amountIn,uint160[],uint32[],uint256 gasEstimate)",
  "function quoteExactInput(bytes,uint256) returns(uint256 amountOut,uint160[],uint32[],uint256 gasEstimate)",
];
export function checkedRoute(route: V3Route): V3Route {
  const tokens = route.tokens.map(asAddress);
  if (route.kind !== "v3" || tokens.length < 2 || tokens.length > 3 || route.fees.length !== tokens.length - 1 ||
      !sameAddress(tokens[0], BASE_USDC) || new Set(tokens.map(t => t.toLowerCase())).size !== tokens.length ||
      (tokens.length === 3 && !sameAddress(tokens[1], BASKET_WETH)) ||
      route.fees.some(fee => !Number.isSafeInteger(fee) || !MARKET_BRIDGE_FEES.some(allowed => allowed === fee)))
    throw new Error("Invalid USDC basket V3 path.");
  return { kind: "v3", tokens, fees: [...route.fees] };
}

/** Uniswap exact-output paths encode the output token first. */
export function encodeV3ExactOutputPath(route: V3Route): `0x${string}` {
  const checked = checkedRoute(route);
  const tokens = [...checked.tokens].reverse();
  const fees = [...checked.fees].reverse();
  const types = ["address"];
  const values: (string | number)[] = [tokens[0]];
  fees.forEach((fee, i) => { types.push("uint24", "address"); values.push(fee, tokens[i + 1]); });
  return solidityPacked(types, values) as `0x${string}`;
}

// Canonical Base deployment and IV4Quoter. See Uniswap v4 deployment registry.
export const BASE_V4_QUOTER = "0x0d5e0f971ed27fbff6c2837bf31316121532048d";
export const V4_BASKET_QUOTER_ABI = [
  "function poolManager() view returns(address)",
  "function quoteExactOutput((address exactCurrency,(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 exactAmount)) returns(uint256 amountIn,uint256 gasEstimate)",
  "function quoteExactInput((address exactCurrency,(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 exactAmount)) returns(uint256 amountOut,uint256 gasEstimate)",
] as const;

/** Preserve the existing wallet API while letting server callers distinguish a stale snapshot. */
export class V4QuoteError extends Error {
  constructor(readonly code: "BLOCK_REPLACED" | "WRONG_MANAGER" | "INVALID_QUOTE", message: string) {
    super(message);
  }
}

/** Quote the whole V4 path with fees and price impact at the same pinned block. */
export async function quoteV4BasketExactOutput(provider: AbstractProvider, input: Address, output: Address,
  pools: PoolKey[], amountOut: bigint, block: BlockRef): Promise<bigint> {
  if (amountOut <= 0n || amountOut >= 1n << 127n) throw new Error("Invalid V4 basket output amount.");
  parseExecutionRoute({kind:"v4",pools});
  if (sameAddress(input,output) && pools.length === 0) return amountOut;
  if (!pools.length) throw new Error("Missing V4 basket path.");
  const network = await provider.getNetwork();
  if (![8453n,31337n].includes(network.chainId)) throw new Error("V4 basket quotes require Base or its fork.");
  if ((await provider.getBlock(block.number))?.hash !== block.hash) throw new V4QuoteError("BLOCK_REPLACED", "Basket quote block changed.");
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
  if (!sameAddress(await quoter.poolManager(at),BASE_POOL_MANAGER)) throw new V4QuoteError("WRONG_MANAGER", "Unexpected V4 quoter manager.");
  const result = await quoter.quoteExactOutput.staticCall({exactCurrency:output,path,exactAmount:amountOut},at);
  if (typeof result.amountIn !== "bigint" || result.amountIn <= 0n || result.amountIn >= 1n << 127n)
    throw new V4QuoteError("INVALID_QUOTE", "Invalid V4 basket quote.");
  if ((await provider.getBlock(block.number))?.hash !== block.hash) throw new V4QuoteError("BLOCK_REPLACED", "Basket quote block changed.");
  return result.amountIn;
}

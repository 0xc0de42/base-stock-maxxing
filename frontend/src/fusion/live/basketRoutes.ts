import { Contract, ZeroAddress, type AbstractProvider } from "ethers";
import baseRoute from "../../../config/base-usdt-route.json";
import { MARKET_BRIDGE_FEES, type SpotRatio } from "./valuation";
import type { Address, BlockRef, ExecutionRoute } from "./types";
import { asAddress, sameAddress } from "./units";

import {
  BASKET_WETH,
  BASKET_V3_QUOTER,
  checkedRoute,
  encodeV3ExactOutputPath,
  V3_BASKET_QUOTER_ABI,
} from "../../../../packages/fusion-read/src/routeQuotes";
export {
  BASKET_WETH,
  BASKET_V3_QUOTER,
  encodeV3ExactOutputPath,
} from "../../../../packages/fusion-read/src/routeQuotes";
type V3Route = Extract<ExecutionRoute, { kind: "v3" }>;
export interface BasketRouteIssue {
  code: "POOL_UNAVAILABLE" | "READ_FAILED" | "QUOTE_FAILED";
  message: string;
  tokens: Address[];
  fees: number[];
}
export interface V3BasketCandidate {
  route: V3Route;
  pools: Address[];
  /** Output token raw units per USDC raw unit, before execution fees and price impact. */
  spotRatio: SpotRatio;
}
export interface V3BasketDiscovery {
  candidates: V3BasketCandidate[];
  issues: BasketRouteIssue[];
}
export type V3BasketQuote =
  | {
      status: "available";
      route: V3Route;
      amountIn: bigint;
      amountOut: bigint;
      gasEstimate: bigint;
      block: BlockRef;
      issues: BasketRouteIssue[];
    }
  | { status: "unavailable"; block: BlockRef; issues: BasketRouteIssue[] };

const factoryAbi = ["function getPool(address,address,uint24) view returns(address)"];
const poolAbi = [
  "function token0() view returns(address)",
  "function token1() view returns(address)",
  "function fee() view returns(uint24)",
  "function liquidity() view returns(uint128)",
  "function slot0() view returns(uint160 sqrtPriceX96,int24,uint16,uint16,uint16,uint8,bool)",
];
const quoteToken = asAddress(baseRoute.usdc);
const Q192 = 1n << 192n;

async function checkedBlock(provider: AbstractProvider, block: BlockRef) {
  if (!Number.isSafeInteger(block.number) || block.number < 0 || !/^0x[0-9a-f]{64}$/i.test(block.hash))
    throw new Error("Invalid basket quote block.");
  const [network, current] = await Promise.all([provider.getNetwork(), provider.getBlock(block.number)]);
  if (![31337n, 8453n].includes(network.chainId)) throw new Error("Basket routing requires Base or its local fork.");
  if (current?.hash !== block.hash) throw new Error("Basket quote block changed or is unavailable.");
}

/** Discover only canonical V3 pools, with at most one intermediate WETH asset. */
export async function discoverV3BasketRoutes(
  provider: AbstractProvider,
  rawToken: Address,
  block: BlockRef,
): Promise<V3BasketDiscovery> {
  const token = asAddress(rawToken);
  if (sameAddress(token, quoteToken) || sameAddress(token, ZeroAddress))
    throw new Error("Select a non-USDC basket token.");
  await checkedBlock(provider, block);
  const at = { blockTag: block.number };
  const factory = new Contract(baseRoute.v3Factory, factoryAbi, provider);
  const issues: BasketRouteIssue[] = [];
  const pools = new Map<string, { address: Address; ratio: SpotRatio } | null>();
  const pairs: [Address, Address][] = [[quoteToken, token]];
  if (!sameAddress(token, BASKET_WETH)) pairs.push([quoteToken, BASKET_WETH], [BASKET_WETH, token]);
  const reads = pairs.flatMap(([input, output]) => MARKET_BRIDGE_FEES.map((fee) => ({ input, output, fee })));
  for (let start = 0; start < reads.length; start += 4) {
    await Promise.all(
      reads.slice(start, start + 4).map(async ({ input, output, fee }) => {
        const key = input + ":" + output + ":" + fee;
        try {
          const address = asAddress(await factory.getPool(input, output, fee, at));
          if (sameAddress(address, ZeroAddress)) {
            pools.set(key, null);
            return;
          }
          const pool = new Contract(address, poolAbi, provider);
          const [token0, token1, actualFee, liquidity, slot] = await Promise.all([
            pool.token0(at),
            pool.token1(at),
            pool.fee(at),
            pool.liquidity(at),
            pool.slot0(at),
          ]);
          const sqrtPrice: unknown = slot.sqrtPriceX96;
          const forward = sameAddress(input, token0) && sameAddress(output, token1);
          const reverse = sameAddress(input, token1) && sameAddress(output, token0);
          if (
            (!forward && !reverse) ||
            actualFee !== BigInt(fee) ||
            typeof liquidity !== "bigint" ||
            liquidity <= 0n ||
            typeof sqrtPrice !== "bigint" ||
            sqrtPrice <= 0n
          )
            throw new Error("Pool identity or active liquidity is unavailable.");
          const square = sqrtPrice * sqrtPrice;
          pools.set(key, {
            address,
            ratio: forward ? { numerator: square, denominator: Q192 } : { numerator: Q192, denominator: square },
          });
        } catch {
          pools.set(key, null);
          issues.push({
            code: "READ_FAILED",
            message: "Could not verify this canonical V3 pool at the quote block.",
            tokens: [input, output],
            fees: [fee],
          });
        }
      }),
    );
  }
  const routes: V3Route[] = MARKET_BRIDGE_FEES.map((fee) => ({ kind: "v3", tokens: [quoteToken, token], fees: [fee] }));
  if (!sameAddress(token, BASKET_WETH))
    for (const first of MARKET_BRIDGE_FEES)
      for (const second of MARKET_BRIDGE_FEES)
        routes.push({ kind: "v3", tokens: [quoteToken, BASKET_WETH, token], fees: [first, second] });
  const candidates: V3BasketCandidate[] = [];
  for (const route of routes) {
    const legs = route.fees.map((fee, i) => pools.get(route.tokens[i] + ":" + route.tokens[i + 1] + ":" + fee));
    if (legs.some((leg) => !leg)) continue;
    const present = legs.filter((leg): leg is { address: Address; ratio: SpotRatio } => !!leg);
    candidates.push({
      route,
      pools: present.map((leg) => leg.address),
      spotRatio: present.reduce(
        (ratio, leg) => ({
          numerator: ratio.numerator * leg.ratio.numerator,
          denominator: ratio.denominator * leg.ratio.denominator,
        }),
        { numerator: 1n, denominator: 1n },
      ),
    });
  }
  if (!candidates.length)
    issues.push({
      code: "POOL_UNAVAILABLE",
      message: "No active direct USDC or USDC/WETH V3 path is available.",
      tokens: [quoteToken, token],
      fees: [],
    });
  await checkedBlock(provider, block);
  return { candidates, issues };
}

export async function quoteV3BasketCandidates(
  provider: AbstractProvider,
  discovery: V3BasketDiscovery,
  amountOut: bigint,
  block: BlockRef,
): Promise<V3BasketQuote> {
  if (typeof amountOut !== "bigint" || amountOut <= 0n || amountOut >= 1n << 127n)
    throw new Error("Basket output amount must be positive and below the execution limit.");
  await checkedBlock(provider, block);
  const quoter = new Contract(BASKET_V3_QUOTER, V3_BASKET_QUOTER_ABI, provider);
  const at = { blockTag: block.number };
  const [factory, weth] = await Promise.all([quoter.factory(at), quoter.WETH9(at)]);
  if (!sameAddress(factory, baseRoute.v3Factory) || !sameAddress(weth, BASKET_WETH))
    throw new Error("Unexpected Base V3 quoter wiring.");
  const issues = [...discovery.issues];
  const quoted: Extract<V3BasketQuote, { status: "available" }>[] = [];
  for (let start = 0; start < discovery.candidates.length; start += 4) {
    await Promise.all(
      discovery.candidates.slice(start, start + 4).map(async (candidate) => {
        const route = checkedRoute(candidate.route);
        try {
          const result = await quoter.quoteExactOutput.staticCall(encodeV3ExactOutputPath(route), amountOut, at);
          if (
            typeof result.amountIn !== "bigint" ||
            result.amountIn <= 0n ||
            result.amountIn >= 1n << 127n ||
            typeof result.gasEstimate !== "bigint" ||
            result.gasEstimate < 0n
          )
            throw new Error("Invalid quote result.");
          quoted.push({
            status: "available",
            route,
            amountIn: result.amountIn,
            amountOut,
            gasEstimate: result.gasEstimate,
            block: { ...block },
            issues,
          });
        } catch {
          issues.push({
            code: "QUOTE_FAILED",
            message: "This V3 path could not quote the requested basket amount.",
            tokens: route.tokens,
            fees: route.fees,
          });
        }
      }),
    );
  }
  await checkedBlock(provider, block);
  quoted.sort((a, b) =>
    a.amountIn < b.amountIn
      ? -1
      : a.amountIn > b.amountIn
        ? 1
        : encodeV3ExactOutputPath(a.route).localeCompare(encodeV3ExactOutputPath(b.route)),
  );
  return quoted[0] ?? { status: "unavailable", block: { ...block }, issues };
}

export async function quoteV3BasketExactOutput(
  provider: AbstractProvider,
  token: Address,
  amountOut: bigint,
  block: BlockRef,
): Promise<V3BasketQuote> {
  if (typeof amountOut !== "bigint" || amountOut <= 0n || amountOut >= 1n << 127n)
    throw new Error("Basket output amount must be positive and below the execution limit.");
  return quoteV3BasketCandidates(provider, await discoverV3BasketRoutes(provider, token, block), amountOut, block);
}

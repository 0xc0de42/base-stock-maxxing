import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { Contract, ZeroAddress, type AbstractProvider } from "ethers";
import baseRoute from "../../../config/base-usdt-route.json";
import { MARKET_BRIDGE_FEES, type SpotRatio } from "./valuation";
import type { Address, BlockRef, ExecutionRoute } from "./types";
import { asAddress, sameAddress, type InputFailure } from "./units";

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
  /** Why the pool or the path was left out. Never shown. */
  cause?: LegFailure;
}
/** One pool or one path that can't be used. The others still count. */
type LegFailure = InputFailure<"POOL_INVALID" | "QUOTE_INVALID"> | { code: "CALL_FAILED"; cause: unknown };
type BlockFailure = InputFailure<"INVALID_BLOCK" | "WRONG_NETWORK" | "BLOCK_CHANGED">;
/** Why no route was looked for or quoted. The message is the text the visitor sees.
 * A failed read of the block or of the quoter's wiring is not among these: it still rejects with its own error. */
export type BasketRouteFailure =
  BlockFailure | InputFailure<"UNSUPPORTED_TOKEN" | "AMOUNT_OUT_OF_RANGE" | "QUOTER_MISMATCH">;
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

async function checkBlock(provider: AbstractProvider, block: BlockRef): Promise<Result<void, BlockFailure>> {
  if (!Number.isSafeInteger(block.number) || block.number < 0 || !/^0x[0-9a-f]{64}$/i.test(block.hash))
    return err({ code: "INVALID_BLOCK", message: "Invalid basket quote block." });
  const [network, current] = await Promise.all([provider.getNetwork(), provider.getBlock(block.number)]);
  if (![31337n, 8453n].includes(network.chainId))
    return err({ code: "WRONG_NETWORK", message: "Basket routing requires Base or its local fork." });
  if (current?.hash !== block.hash)
    return err({ code: "BLOCK_CHANGED", message: "Basket quote block changed or is unavailable." });
  return ok(undefined);
}

interface PoolLeg {
  input: Address;
  output: Address;
  fee: number;
}
interface VerifiedPool {
  address: Address;
  /** Output raw units per input raw unit. */
  ratio: SpotRatio;
}

/** The canonical pool of one leg, or none if the factory has no such pool. */
async function readPool(
  provider: AbstractProvider,
  { input, output, fee }: PoolLeg,
  block: BlockRef,
): Promise<Result<Option<VerifiedPool>, LegFailure>> {
  const at = { blockTag: block.number };
  try {
    const factory = new Contract(baseRoute.v3Factory, factoryAbi, provider);
    const address = asAddress(await factory.getPool(input, output, fee, at));
    if (sameAddress(address, ZeroAddress)) return ok(none());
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
      return err({ code: "POOL_INVALID", message: "Pool identity or active liquidity is unavailable." });
    const square = sqrtPrice * sqrtPrice;
    return ok(
      some({
        address,
        ratio: forward ? { numerator: square, denominator: Q192 } : { numerator: Q192, denominator: square },
      }),
    );
  } catch (cause) {
    return err({ code: "CALL_FAILED", cause });
  }
}

/** Discover only canonical V3 pools, with at most one intermediate WETH asset. */
export async function discoverV3BasketRoutes(
  provider: AbstractProvider,
  rawToken: Address,
  block: BlockRef,
): Promise<Result<V3BasketDiscovery, BasketRouteFailure>> {
  const token = asAddress(rawToken);
  if (sameAddress(token, quoteToken) || sameAddress(token, ZeroAddress))
    return err({ code: "UNSUPPORTED_TOKEN", message: "Select a non-USDC basket token." });
  const before = await checkBlock(provider, block);
  if (before.kind === "error") return before;
  const issues: BasketRouteIssue[] = [];
  const pools = new Map<string, VerifiedPool>();
  const pairs: [Address, Address][] = [[quoteToken, token]];
  if (!sameAddress(token, BASKET_WETH)) pairs.push([quoteToken, BASKET_WETH], [BASKET_WETH, token]);
  const reads = pairs.flatMap(([input, output]) => MARKET_BRIDGE_FEES.map((fee) => ({ input, output, fee })));
  for (let start = 0; start < reads.length; start += 4) {
    await Promise.all(
      reads.slice(start, start + 4).map(async (leg) => {
        const { input, output, fee } = leg;
        const pool = await readPool(provider, leg, block);
        if (pool.kind === "error")
          issues.push({
            code: "READ_FAILED",
            message: "Could not verify this canonical V3 pool at the quote block.",
            tokens: [input, output],
            fees: [fee],
            cause: pool.error,
          });
        else if (pool.value.kind === "some") pools.set(input + ":" + output + ":" + fee, pool.value.value);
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
    const present = legs.filter((leg): leg is VerifiedPool => !!leg);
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
  const after = await checkBlock(provider, block);
  if (after.kind === "error") return after;
  return ok({ candidates, issues });
}

async function quotePath(
  quoter: Contract,
  route: V3Route,
  amountOut: bigint,
  block: BlockRef,
): Promise<Result<{ amountIn: bigint; gasEstimate: bigint }, LegFailure>> {
  try {
    const { amountIn, gasEstimate } = await quoter.quoteExactOutput.staticCall(
      encodeV3ExactOutputPath(route),
      amountOut,
      { blockTag: block.number },
    );
    if (
      typeof amountIn !== "bigint" ||
      amountIn <= 0n ||
      amountIn >= 1n << 127n ||
      typeof gasEstimate !== "bigint" ||
      gasEstimate < 0n
    )
      return err({ code: "QUOTE_INVALID", message: "Invalid quote result." });
    return ok({ amountIn, gasEstimate });
  } catch (cause) {
    return err({ code: "CALL_FAILED", cause });
  }
}

/** The cheapest path for this amount. That no path could quote it is an answer, not a failure. */
export async function quoteV3BasketCandidates(
  provider: AbstractProvider,
  discovery: V3BasketDiscovery,
  amountOut: bigint,
  block: BlockRef,
): Promise<Result<V3BasketQuote, BasketRouteFailure>> {
  if (typeof amountOut !== "bigint" || amountOut <= 0n || amountOut >= 1n << 127n)
    return err({
      code: "AMOUNT_OUT_OF_RANGE",
      message: "Basket output amount must be positive and below the execution limit.",
    });
  const before = await checkBlock(provider, block);
  if (before.kind === "error") return before;
  const quoter = new Contract(BASKET_V3_QUOTER, V3_BASKET_QUOTER_ABI, provider);
  const at = { blockTag: block.number };
  const [factory, weth] = await Promise.all([quoter.factory(at), quoter.WETH9(at)]);
  if (!sameAddress(factory, baseRoute.v3Factory) || !sameAddress(weth, BASKET_WETH))
    return err({ code: "QUOTER_MISMATCH", message: "Unexpected Base V3 quoter wiring." });
  const issues = [...discovery.issues];
  const quoted: Extract<V3BasketQuote, { status: "available" }>[] = [];
  for (let start = 0; start < discovery.candidates.length; start += 4) {
    await Promise.all(
      discovery.candidates.slice(start, start + 4).map(async (candidate) => {
        const route = checkedRoute(candidate.route);
        const quote = await quotePath(quoter, route, amountOut, block);
        if (quote.kind === "error")
          issues.push({
            code: "QUOTE_FAILED",
            message: "This V3 path could not quote the requested basket amount.",
            tokens: route.tokens,
            fees: route.fees,
            cause: quote.error,
          });
        else quoted.push({ status: "available", route, ...quote.value, amountOut, block: { ...block }, issues });
      }),
    );
  }
  const after = await checkBlock(provider, block);
  if (after.kind === "error") return after;
  quoted.sort((a, b) =>
    a.amountIn < b.amountIn
      ? -1
      : a.amountIn > b.amountIn
        ? 1
        : encodeV3ExactOutputPath(a.route).localeCompare(encodeV3ExactOutputPath(b.route)),
  );
  return ok(quoted[0] ?? { status: "unavailable", block: { ...block }, issues });
}

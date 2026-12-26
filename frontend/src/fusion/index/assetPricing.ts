import { some, none, type Option, err, ok, type Result } from "@fusion/catalog-contracts";
import { Contract, Interface, solidityPacked } from "ethers";
import { vaultMarketRatio } from "../../../../packages/fusion-read/src/vaultRoutes";
import { EXECUTOR_ABI } from "../live/abi";
import {
  BASKET_V3_QUOTER,
  discoverV3BasketRoutes,
  quoteV3BasketCandidates,
  type BasketRouteFailure,
} from "../live/basketRoutes";
import { requireConstituentAtSnapshot } from "../live/constituentAvailability";
import { encodeExecutionRoute } from "../live/executionRoutes";
import type { Address, BlockRef } from "../live/types";
import { asAddress, sameAddress, type InputFailure } from "../live/units";
import { BASE_V4_QUOTER, quoteV4BasketExactOutput } from "../live/v4BasketQuote";
import {
  BASE_POOL_MANAGER,
  readV4SpotStates,
  spotRatioForRoute,
  storedV3Spot,
  type SpotRatio,
} from "../live/valuation";
import nativeAbi from "../live/venues/clanker-route-abis.json";
import type { IndexRoute } from "./types";

import { acceptedInput } from "./quoteTerms";
import { quoteBacking, type BackingFailure } from "./basketBacking";
import type { QuoteContext } from "./quoteContext";
const NATIVE_FACTORY = "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0";
const NATIVE_HOOK = "0x5E320eA6278107968C119942E57d876c5F922AcC";
const AERO_QUOTER = "0x1dDfeC5058180C207F55BB77D95AcDd0d8227868";
const AERO_QUOTES = new Interface([
  "function quoteExactInputSingleV3(address,address,uint256,uint160) returns(uint256,uint160,uint32)",
  "function quoteExactOutputSingleV3(address,address,uint256,uint160) returns(uint256,uint160,uint32)",
]);
/** How USDC reaches an asset, and its pool price: asset units for each USDC unit. */
export interface PricedRoute {
  route: IndexRoute;
  ratio: SpotRatio;
}
/** Why an asset can't be bought with USDC for a basket. The message is the text the visitor sees.
 * A failed read is not one of these: it still rejects with its own error. */
export type AssetFailure =
  | BackingFailure
  | BasketRouteFailure
  | InputFailure<"NOT_A_LEAF" | "NO_ROUTE" | "NO_PRICE" | "DEPOSIT_TOO_SMALL" | "NO_QUOTE">;
export async function findRoute(
  ctx: QuoteContext,
  address: Address,
  block: BlockRef,
): Promise<Result<PricedRoute, AssetFailure>> {
  if (sameAddress(address, ctx.client.manifest.settlementToken))
    return ok({ route: { kind: "v4", pools: [] }, ratio: { numerator: 1n, denominator: 1n } });
  await requireConstituentAtSnapshot(ctx.client.provider, ctx.client.manifest.chainId, address, block);
  if (ctx.feeEnabled) {
    const route = await ctx.feeRoute(address, block);
    if (route.kind === "index" && (await ctx.vault(address).nestingDepth({ blockTag: block.number })) !== 0n)
      return err({ code: "NOT_A_LEAF", message: "Only leaf vaults can be selected as constituents." });
    const ratio = await ctx.client.ratio(address, route, block);
    if (!ratio) return err({ code: "NO_PRICE", message: `No approved USDC value for ${address}.` });
    return ok({ route, ratio });
  }
  let route = ctx.client.manifest.assets?.find((a) => sameAddress(a.address, address))?.route;
  if (!route) {
    const f = new Contract(NATIVE_FACTORY, nativeAbi.factory, ctx.client.provider),
      at = { blockTag: block.number };
    if (await f.isLaunchToken(address, at)) {
      const rights = await f.creatorRights(address, at),
        hook = new Contract(NATIVE_HOOK, nativeAbi.hook, ctx.client.provider);
      const c = await hook.poolConfig(rights.poolId, at);
      if (
        c.initialized &&
        sameAddress(c.token, address) &&
        sameAddress(c.quoteToken, ctx.client.manifest.settlementToken)
      ) {
        const [currency0, currency1] =
          BigInt(address) < BigInt(c.quoteToken)
            ? [address, asAddress(c.quoteToken)]
            : [asAddress(c.quoteToken), address];
        route = {
          kind: "v4",
          pools: [
            {
              currency0,
              currency1,
              hooks: asAddress(NATIVE_HOOK),
              fee: 0,
              tickSpacing: Number(await f.tickSpacing(at)),
            },
          ],
        };
      }
    }
  }
  if (!route) {
    const discovery = await discoverV3BasketRoutes(ctx.client.provider, address, block);
    if (discovery.kind === "error") return discovery;
    const candidate = discovery.value.candidates[0];
    if (!candidate) return err({ code: "NO_ROUTE", message: `No liquid USDC route for ${address}.` });
    route = candidate.route;
  }
  await new Contract(ctx.client.manifest.contracts.executor, EXECUTOR_ABI, ctx.client.provider).validateTypedRoute(
    encodeExecutionRoute(route),
    ctx.client.manifest.settlementToken,
    address,
    { blockTag: block.number },
  );
  const ratio = await ctx.client.ratio(address, route, block);
  if (!ratio) return err({ code: "NO_PRICE", message: `No active price for ${address}.` });
  return ok({ route, ratio });
}
export async function readRatio(
  ctx: QuoteContext,
  address: Address,
  route: IndexRoute,
  block: BlockRef,
): Promise<Option<SpotRatio>> {
  if (sameAddress(address, ctx.client.manifest.settlementToken)) return some({ numerator: 1n, denominator: 1n });
  if (route.kind === "index") {
    const market = await ctx.client.market(route.address, undefined, block, false);
    return market.backingUsdc && market.supply > 0n
      ? some({ numerator: market.supply, denominator: market.backingUsdc })
      : none();
  }
  const ratio =
    route.kind === "aerodrome"
      ? await vaultMarketRatio(ctx.client.provider, ctx.client.manifest.settlementToken, address, route, block)
      : route.kind === "v3"
        ? await storedV3Spot(ctx.client.provider, route, block)
        : spotRatioForRoute(
            ctx.client.manifest.settlementToken,
            address,
            route.pools,
            await readV4SpotStates(ctx.client.provider, BASE_POOL_MANAGER, route.pools, block),
          );
  return ratio === undefined ? none() : some(ratio);
}
async function stockQuote(
  ctx: QuoteContext,
  {
    method,
    pool,
    token,
    amount,
    block,
  }: {
    method: "quoteExactInputSingleV3" | "quoteExactOutputSingleV3";
    pool: Address;
    token: Address;
    amount: bigint;
    block: BlockRef;
  },
): Promise<bigint> {
  const data = AERO_QUOTES.encodeFunctionData(method, [pool, token, amount, 0]);
  return AERO_QUOTES.decodeFunctionResult(method, await ctx.callAt({ to: AERO_QUOTER, data }, block))[0];
}
export async function quoteCost({
  ctx,
  address,
  route,
  amount,
  block,
}: {
  ctx: QuoteContext;
  address: Address;
  route: IndexRoute;
  amount: bigint;
  block: BlockRef;
}): Promise<Result<bigint, AssetFailure>> {
  const usdc = ctx.client.manifest.settlementToken;
  if (amount <= 0n)
    return err({ code: "DEPOSIT_TOO_SMALL", message: "Deposit is too small for one of the basket assets." });
  if (sameAddress(address, usdc)) return ok(amount);
  switch (route.kind) {
    case "aerodrome":
      return ok(
        await stockQuote(ctx, { method: "quoteExactOutputSingleV3", pool: route.pool, token: usdc, amount, block }),
      );
    case "index": {
      const market = await ctx.client.market(route.address, undefined, block, false);
      const quote = await quoteBacking({ ctx, market, shares: amount, deposit: true });
      return quote.kind === "error" ? quote : ok(quote.value.fees.gross);
    }
    case "v4":
      return ok(await quoteV4BasketExactOutput(ctx.client.provider, usdc, address, route.pools, amount, block));
    case "v3": {
      const quote = await quoteV3BasketCandidates(
        ctx.client.provider,
        { candidates: [{ route, pools: [], spotRatio: { numerator: 1n, denominator: 1n } }], issues: [] },
        amount,
        block,
      );
      if (quote.kind === "error") return quote;
      if (quote.value.status !== "available")
        return err({ code: "NO_QUOTE", message: `This deposit amount cannot be quoted for ${address}.` });
      return ok(quote.value.amountIn);
    }
  }
}
export async function quoteProceeds({
  ctx,
  address,
  route,
  amount,
  block,
}: {
  ctx: QuoteContext;
  address: Address;
  route: IndexRoute;
  amount: bigint;
  block: BlockRef;
}): Promise<bigint> {
  if (!amount) return 0n;
  if (sameAddress(address, ctx.client.manifest.settlementToken)) return amount;
  if (route.kind === "aerodrome")
    return stockQuote(ctx, { method: "quoteExactInputSingleV3", pool: route.pool, token: address, amount, block });
  if (route.kind === "index") {
    const quote = await quoteBacking({
      ctx,
      market: await ctx.client.market(route.address, undefined, block, false),
      shares: amount,
      deposit: false,
    });
    if (quote.kind === "error") return acceptedInput(quote);
    const { fees } = quote.value;
    return fees.gross - fees.total;
  }
  if (route.kind === "v3") {
    const tokens = [...route.tokens].reverse(),
      fees = [...route.fees].reverse(),
      types = ["address"],
      values: Array<string | number> = [tokens[0]];
    fees.forEach((fee, i) => {
      types.push("uint24", "address");
      values.push(fee, tokens[i + 1]);
    });
    const q = new Contract(
      BASKET_V3_QUOTER,
      ["function quoteExactInput(bytes,uint256) returns(uint256 amountOut,uint160[],uint32[],uint256 gasEstimate)"],
      ctx.client.provider,
    );
    return (await q.quoteExactInput.staticCall(solidityPacked(types, values), amount, { blockTag: block.number }))
      .amountOut;
  }
  let current = address;
  const path = [...route.pools].reverse().map((p) => {
    const next = sameAddress(current, p.currency0) ? p.currency1 : p.currency0;
    current = next;
    return { intermediateCurrency: next, fee: p.fee, tickSpacing: p.tickSpacing, hooks: p.hooks, hookData: "0x" };
  });
  const q = new Contract(
    BASE_V4_QUOTER,
    [
      "function quoteExactInput((address exactCurrency,(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 exactAmount)) returns(uint256 amountOut,uint256 gasEstimate)",
    ],
    ctx.client.provider,
  );
  return (
    await q.quoteExactInput.staticCall(
      { exactCurrency: address, path, exactAmount: amount },
      { blockTag: block.number },
    )
  ).amountOut;
}

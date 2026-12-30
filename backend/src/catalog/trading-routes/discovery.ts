import { contractReverted } from "./revert";
import { Contract, isAddress, ZeroAddress, type JsonRpcProvider } from "ethers";
import { err, ok, uint256Schema, type Result, type RouteStatus } from "@fusion/catalog-contracts";
import { BASE_CLANKER_DEPLOYMENTS } from "../../../../packages/catalog-domain/src/clanker-deployments";
import {
  BASE_FACTORY,
  BASE_HOOK,
  BASE_POSITION_MANAGER,
  InvalidRegistration,
  LEGACY_REGISTRY,
  POSITIONS,
  readNativePool,
  registeredV4Pool,
} from "../../../../packages/fusion-read/src/clankerRegistration";
import { asAddress, sameAddress } from "../../../../packages/fusion-read/src/readAddress";
import {
  BASE_USDC,
  BASE_V3_FACTORY,
  BASE_V4_QUOTER,
  BASKET_V3_QUOTER,
  BASKET_WETH,
  V3_BASKET_QUOTER_ABI,
  V4_BASKET_QUOTER_ABI,
  V4QuoteError,
  encodeV3ExactOutputPath,
  quoteV4BasketExactOutput,
} from "../../../../packages/fusion-read/src/routeQuotes";
import { BASE_POOL_MANAGER, multiply, poolIdOf, type SpotRatio } from "../../../../packages/fusion-read/src/spot";
import type { Address, BlockRef, ExecutionRoute, PoolKey } from "../../../../packages/fusion-read/src/types";
import { vaultMarketRatio } from "../../../../packages/fusion-read/src/vaultRoutes";
import type { ClankerLaunch } from "../indexer/contract";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID } from "../../config/constants";

export type RouteFailure = Extract<RouteStatus, { status: "retry" | "unavailable" }>;
/** An RPC read that threw. It isn't a `RouteStatus`, so a caller has to handle the cause before it answers. */
type ReadFailure = { status: "failed"; cause: unknown };
type Discovery<T> = Result<T, RouteFailure | ReadFailure>;
export type Registration = { route: ExecutionRoute; positionId: bigint };
type Candidate = Registration & { ratio: SpotRatio };
const readFailed = (cause: unknown): Discovery<never> => err({ status: "failed", cause });
const unavailable = (reason: Extract<RouteFailure, { status: "unavailable" }>["reason"]): Discovery<never> =>
  err({ status: "unavailable", reason });
const unsupported = unavailable("UNSUPPORTED_POOL");
const illiquid = unavailable("INSUFFICIENT_LIQUIDITY");
const replaced: Discovery<never> = err({ status: "retry", reason: "BLOCK_REPLACED" });

// Mirror LocalClankerVaultExecution policy 1. The launch position and the protocol
// determine the only permitted bridge. Alternative fees are not registrable.
const V4_HOOK = "0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC";
const V3_SPACING = new Map([
  [100, 1n],
  [500, 10n],
  [3000, 60n],
  [10000, 200n],
]);
const V3_POOL = [
  "function token0() view returns(address)",
  "function token1() view returns(address)",
  "function fee() view returns(uint24)",
  "function factory() view returns(address)",
  "function tickSpacing() view returns(int24)",
  "function liquidity() view returns(uint128)",
  "function slot0() view returns(uint160 sqrtPriceX96,int24,uint16,uint16,uint16,uint8,bool)",
];
const sorted = (a: Address, b: Address) => (BigInt(a) < BigInt(b) ? [a, b] : [b, a]);

function quoteCurrency(token: Address, currency0: Address, currency1: Address): Discovery<Address> {
  if (BigInt(currency0) >= BigInt(currency1)) return unsupported;
  const other = token === currency0 ? currency1 : token === currency1 ? currency0 : undefined;
  if (!other) return unsupported;
  return other === BASE_USDC || other === BASKET_WETH ? ok(other) : unavailable("UNSUPPORTED_CURRENCY");
}

/** One swap of a V3 path, through the pool of its two tokens and fee. */
interface V3Hop {
  input: Address;
  output: Address;
  fee: number;
}

async function v3Leg(
  provider: JsonRpcProvider,
  { input, output, fee }: V3Hop,
  block: BlockRef,
): Promise<Discovery<SpotRatio>> {
  const spacing = V3_SPACING.get(fee);
  if (!spacing) return unsupported;
  const at = { blockTag: block.number };
  const factory = new Contract(
    BASE_V3_FACTORY,
    ["function getPool(address,address,uint24) view returns(address)"],
    provider,
  );
  const address = await factory.getPool(input, output, fee, at);
  if (address === ZeroAddress) return unsupported;
  const pool = new Contract(address, V3_POOL, provider);
  const [a, b, tier, owner, ticks, liquidity, slot] = await Promise.all([
    pool.token0(at),
    pool.token1(at),
    pool.fee(at),
    pool.factory(at),
    pool.tickSpacing(at),
    pool.liquidity(at),
    pool.slot0(at),
  ]);
  const [token0, token1] = sorted(input, output);
  if (a !== token0 || b !== token1 || owner !== BASE_V3_FACTORY || tier !== BigInt(fee) || ticks !== spacing)
    return unsupported;
  const price: unknown = slot.sqrtPriceX96;
  if (typeof price !== "bigint" || price <= 0n || typeof liquidity !== "bigint" || liquidity <= 0n) return illiquid;
  const square = price * price;
  return ok(
    output === token1 ? { numerator: square, denominator: 1n << 192n } : { numerator: 1n << 192n, denominator: square },
  );
}

async function v3Candidate(
  provider: JsonRpcProvider,
  launch: ClankerLaunch,
  token: Address,
  block: BlockRef,
): Promise<Discovery<Candidate>> {
  const at = { blockTag: block.number };
  const attested = launch.version === "v0" || launch.version === "v1";
  let id: bigint;
  if (attested) {
    if (launch.positionId.kind === "none" || !uint256Schema.safeParse(launch.positionId.value).success)
      return unsupported;
    id = BigInt(launch.positionId.value);
  } else {
    const entry = await new Contract(launch.factory, LEGACY_REGISTRY, provider).deploymentInfoForToken(token, at);
    if (entry.token !== token || typeof entry.positionId !== "bigint") return unsupported;
    id = entry.positionId;
    if (launch.positionId.kind === "some" && id.toString() !== launch.positionId.value) return unsupported;
  }
  if (id <= 0n) return unsupported;
  const position = await new Contract(BASE_POSITION_MANAGER, POSITIONS, provider).positions(id, at);
  const quote = quoteCurrency(token, position.token0, position.token1);
  if (quote.kind === "error") return quote;
  const fee = Number(position.fee);
  const route: Extract<ExecutionRoute, { kind: "v3" }> =
    quote.value === BASE_USDC
      ? { kind: "v3", tokens: [BASE_USDC, token], fees: [fee] }
      : { kind: "v3", tokens: [BASE_USDC, BASKET_WETH, token], fees: [100, fee] };
  const legs = await Promise.all(
    route.fees.map((tier, i) =>
      v3Leg(provider, { input: route.tokens[i], output: route.tokens[i + 1], fee: tier }, block),
    ),
  );
  let ratio = { numerator: 1n, denominator: 1n };
  for (const leg of legs) {
    if (leg.kind === "error") return leg;
    ratio = multiply(ratio, leg.value.numerator, leg.value.denominator);
  }
  return ok({ route, ratio, positionId: attested ? id : 0n });
}

async function v4Candidate(
  provider: JsonRpcProvider,
  version: "v4" | "v5",
  token: Address,
  block: BlockRef,
): Promise<Discovery<Candidate>> {
  let key: PoolKey;
  if (version === "v5") {
    const native = await readNativePool(provider, token, block, BASE_POOL_MANAGER, BASE_FACTORY, BASE_HOOK);
    if (!native) return unsupported;
    const [currency0, currency1] = sorted(token, native.quote);
    const tickSpacing = Number(await native.factory.tickSpacing({ blockTag: block.number }));
    key = { currency0, currency1, tickSpacing, fee: 0, hooks: native.hooks };
    if (tickSpacing <= 0 || tickSpacing > 32767 || currency0 === currency1 || poolIdOf(key) !== native.poolId)
      return unsupported;
  } else {
    const locker = await registeredV4Pool(provider, token, block);
    if (!locker) return unsupported;
    key = await locker();
    if (key.hooks !== V4_HOOK) return unavailable("UNSUPPORTED_HOOK");
    if (key.fee !== 0x800000 || key.tickSpacing <= 0 || key.tickSpacing > 32767) return unsupported;
  }
  const quote = quoteCurrency(token, key.currency0, key.currency1);
  if (quote.kind === "error") return quote;
  const pools = [key];
  if (quote.value === BASKET_WETH)
    pools.unshift({
      currency0: BASKET_WETH,
      currency1: BASE_USDC,
      fee: 3000,
      tickSpacing: 60,
      hooks: asAddress(ZeroAddress),
    });
  const route: ExecutionRoute = { kind: "v4", pools };
  const ratio = await vaultMarketRatio(provider, BASE_USDC, token, route, block);
  return ratio ? ok({ route, ratio, positionId: 0n }) : illiquid;
}

// Probe one USDC of spot output, reserving 1% slippage and the maximum 10%
// inclusive vault fee on both sides. Weighted baskets still need a funded preflight.
async function verifyQuotes(
  provider: JsonRpcProvider,
  token: Address,
  { route, ratio, positionId }: Candidate,
  block: BlockRef,
): Promise<Discovery<Registration>> {
  const amount = (1_000_000n * ratio.numerator) / ratio.denominator;
  if (amount <= 0n || amount >= 1n << 127n) return illiquid;
  const at = { blockTag: block.number };
  let spend: unknown;
  let sell: () => Promise<unknown>;
  if (route.kind === "v3") {
    const quoter = new Contract(BASKET_V3_QUOTER, V3_BASKET_QUOTER_ABI, provider);
    const [factory, weth] = await Promise.all([quoter.factory(at), quoter.WETH9(at)]);
    if (factory !== BASE_V3_FACTORY || weth !== BASKET_WETH) return unsupported;
    // Exact output takes the reverse buy path, which is also the exact-input sale path.
    const path = encodeV3ExactOutputPath(route);
    spend = (await quoter.quoteExactOutput.staticCall(path, amount, at)).amountIn;
    sell = async () => (await quoter.quoteExactInput.staticCall(path, amount, at)).amountOut;
  } else {
    spend = await quoteV4BasketExactOutput(provider, BASE_USDC, token, route.pools, amount, block);
    const quoter = new Contract(BASE_V4_QUOTER, V4_BASKET_QUOTER_ABI, provider);
    let current = token;
    const path = [...route.pools].reverse().map((pool) => {
      current = current === pool.currency0 ? pool.currency1 : pool.currency0;
      return {
        intermediateCurrency: current,
        fee: pool.fee,
        tickSpacing: pool.tickSpacing,
        hooks: pool.hooks,
        hookData: "0x",
      };
    });
    sell = async () =>
      (await quoter.quoteExactInput.staticCall({ exactCurrency: token, path, exactAmount: amount }, at)).amountOut;
  }
  if (typeof spend !== "bigint" || spend <= 0n || spend * 101n > 5_000_000n * 90n) return illiquid;
  try {
    const proceeds = await sell();
    if (typeof proceeds !== "bigint" || (((proceeds * 90n) / 100n) * 99n) / 100n <= 0n)
      return unavailable("SALE_FAILED");
    return ok({ route, positionId });
  } catch (error) {
    return contractReverted(error) ? unavailable("SALE_FAILED") : readFailed(error);
  }
}

export async function discoverRoute(
  provider: JsonRpcProvider,
  launch: ClankerLaunch,
  block: BlockRef,
): Promise<Discovery<Registration>> {
  if (
    launch.chainId !== BASE_CHAIN_ID ||
    !isAddress(launch.token) ||
    !BASE_CLANKER_DEPLOYMENTS.some((d) => d.version === launch.version && sameAddress(d.factory, launch.factory))
  )
    return unavailable("NO_LAUNCH");
  const token = asAddress(launch.token);
  if (token === BASE_USDC || token === BASKET_WETH || token === ZeroAddress) return unsupported;
  if (launch.blockNumber > block.number) return unavailable("NOT_ON_FORK");
  try {
    if ((await provider.getNetwork()).chainId !== BigInt(ANVIL_CHAIN_ID)) return unavailable("WRONG_DEPLOYMENT");
    if ((await provider.getBlock(block.number))?.hash !== block.hash) return replaced;
    if ((await provider.getCode(token, block.number)) === "0x") return unavailable("NOT_ON_FORK");
    const decimals: unknown = await new Contract(token, ["function decimals() view returns(uint8)"], provider).decimals(
      { blockTag: block.number },
    );
    if (typeof decimals !== "bigint" || decimals > 18n) return unsupported;
    const candidate =
      launch.version === "v4" || launch.version === "v5"
        ? await v4Candidate(provider, launch.version, token, block)
        : await v3Candidate(provider, launch, token, block);
    if (candidate.kind === "error") return candidate;
    const result = await verifyQuotes(provider, token, candidate.value, block).catch((error: unknown) => {
      if (error instanceof V4QuoteError) {
        switch (error.code) {
          case "BLOCK_REPLACED":
            return replaced;
          case "WRONG_MANAGER":
            return unsupported;
          case "INVALID_QUOTE":
            return illiquid;
        }
      }
      return contractReverted(error) ? illiquid : readFailed(error);
    });
    if (result.kind === "error" && result.error.status === "failed") return result;
    return (await provider.getBlock(block.number))?.hash === block.hash ? result : replaced;
  } catch (error) {
    return error instanceof InvalidRegistration || contractReverted(error) ? unsupported : readFailed(error);
  }
}

import { AbiCoder, Contract, getAddress, keccak256, toBeHex, ZeroAddress, type AbstractProvider } from "ethers";
import type { Address, BlockRef, ExecutionRoute, PoolKey } from "./types";
const baseRoute = { v3Factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD" };
// Pinned to @uniswap/v4-core@1.0.2 StateLibrary / PoolIdLibrary / Slot0.
// Source hashes and exact layout references: docs/V4-SPOT-VALUATION.md.
const POOLS_SLOT = 6n;
const LIQUIDITY_OFFSET = 3n;
const MASK_160 = (1n << 160n) - 1n;
const MASK_128 = (1n << 128n) - 1n;
const Q192 = 1n << 192n;
const UINT256_MASK = (1n << 256n) - 1n;
export const V4_EXTSLOAD_ABI = ["function extsload(bytes32[] slots) view returns(bytes32[] values)"] as const;
export const BASE_POOL_MANAGER = "0x498581fF718922c3f8e6A244956aF099B2652b2b";
const coder = AbiCoder.defaultAbiCoder();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface V4SpotState { sqrtPriceX96: bigint; liquidity: bigint }
export interface SpotRatio { numerator: bigint; denominator: bigint }
export function validKey(key: PoolKey): PoolKey {
  const currency0 = getAddress(key.currency0) as Address, currency1 = getAddress(key.currency1) as Address;
  if (BigInt(currency0) >= BigInt(currency1)
    || !Number.isInteger(key.fee) || key.fee < 0 || key.fee > 0xffffff
    || !Number.isInteger(key.tickSpacing) || key.tickSpacing <= 0 || key.tickSpacing > 32767) throw new Error("Invalid V4 pool key");
  return { currency0, currency1, fee: key.fee, tickSpacing: key.tickSpacing, hooks: getAddress(key.hooks) as Address };
}
export function poolIdOf(key: PoolKey): `0x${string}` {
  const k = validKey(key);
  return keccak256(coder.encode(["address", "address", "uint24", "int24", "address"],
    [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks])) as `0x${string}`;
}
export function v4PoolStateSlots(key: PoolKey): [string, string] {
  // Two complete 32-byte words: identical to StateLibrary's abi.encodePacked(id, POOLS_SLOT).
  const slot = keccak256(coder.encode(["bytes32", "uint256"], [poolIdOf(key), POOLS_SLOT]));
  return [slot, toBeHex((BigInt(slot) + LIQUIDITY_OFFSET) & UINT256_MASK, 32)];
}

/** One sparse extsload call for all unique pools, at the caller's snapshot block. */
export async function readV4SpotStates(provider: AbstractProvider, manager: string, keys: PoolKey[], block: BlockRef): Promise<Map<string, V4SpotState | undefined>> {
  const unique = new Map<string, PoolKey>();
  for (const key of keys) unique.set(poolIdOf(key), key);
  if (unique.size > 64) throw new Error("Too many pools in one spot valuation");
  const result = new Map<string, V4SpotState | undefined>();
  if (!unique.size) return result;
  const entries = [...unique], slots = entries.flatMap(([, key]) => v4PoolStateSlots(key));
  const values = await new Contract(getAddress(manager), V4_EXTSLOAD_ABI, provider).extsload(slots, { blockTag: block.number });
  if (values.length !== slots.length) throw new Error("PoolManager returned an invalid storage response");
  entries.forEach(([id], i) => {
    const sqrtPriceX96 = BigInt(values[i * 2]) & MASK_160;
    const liquidity = BigInt(values[i * 2 + 1]) & MASK_128;
    result.set(id, sqrtPriceX96 === 0n || liquidity === 0n ? undefined : { sqrtPriceX96, liquidity });
  });
  return result;
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) { const r = a % b; a = b; b = r; }
  return a;
}
export function multiply(a: SpotRatio, numerator: bigint, denominator: bigint): SpotRatio {
  // Cancel cross factors before multiplication. No floating-point conversion or
  // per-hop integer rounding is used, even when token decimals differ.
  const x = gcd(a.numerator, denominator), y = gcd(numerator, a.denominator);
  return { numerator: (a.numerator / x) * (numerator / y), denominator: (a.denominator / y) * (denominator / x) };
}

const BASE_WETH = "0x4200000000000000000000000000000000000006";
const V3_FACTORY_ABI = ["function getPool(address,address,uint24) view returns(address)"];
const V3_POOL_ABI = [
  "function token0() view returns(address)", "function token1() view returns(address)",
  "function fee() view returns(uint24)", "function factory() view returns(address)",
  "function liquidity() view returns(uint128)",
  "function slot0() view returns(uint160 sqrtPriceX96,int24,uint16,uint16,uint16,uint8,bool)",
];

export async function v3RatioTo(provider: AbstractProvider, poolAddress: Address, output: Address, block: BlockRef) {
  const at = { blockTag: block.number };
  const pool = new Contract(poolAddress, V3_POOL_ABI, provider);
  const [token0, token1, fee, factory, liquidity, slot] = await Promise.all([
    pool.token0(at), pool.token1(at), pool.fee(at), pool.factory(at), pool.liquidity(at), pool.slot0(at),
  ]);
  if (!same(factory, baseRoute.v3Factory) || (!same(output, token0) && !same(output, token1)) ||
    liquidity === 0n || slot.sqrtPriceX96 === 0n) throw new Error(`No active canonical V3 price in pool ${poolAddress}.`);
  const canonical = await new Contract(baseRoute.v3Factory, V3_FACTORY_ABI, provider).getPool(token0, token1, fee, at);
  if (!same(canonical, poolAddress)) throw new Error(`Unregistered V3 pricing pool ${poolAddress}.`);
  const square = BigInt(slot.sqrtPriceX96) ** 2n;
  return same(output, token1)
    ? { input: token0 as Address, ratio: { numerator: square, denominator: Q192 } }
    : { input: token1 as Address, ratio: { numerator: Q192, denominator: square } };
}

/** Mark precisely the stored V3 path; this is a valuation, never a swap quote. */
export async function storedV3Spot(provider: AbstractProvider, route: Extract<ExecutionRoute, {kind: "v3"}>, block: BlockRef): Promise<SpotRatio | undefined> {
  if(route.tokens.length !== route.fees.length + 1 || route.fees.length < 1 || route.fees.length > 2) return undefined;
  let ratio: SpotRatio = {numerator: 1n, denominator: 1n};
  const factory = new Contract(baseRoute.v3Factory, V3_FACTORY_ABI, provider);
  for(let i=0;i<route.fees.length;i++) {
    const pool = await factory.getPool(route.tokens[i],route.tokens[i+1],route.fees[i],{blockTag:block.number});
    if(same(pool,ZeroAddress)) return undefined;
    const leg = await v3RatioTo(provider,pool,route.tokens[i+1],block);
    if(!same(leg.input,route.tokens[i])) return undefined;
    ratio = multiply(ratio,leg.ratio.numerator,leg.ratio.denominator);
  }
  return ratio;
}

/** Raw output units per raw input unit along a validated route. Never an executable quote. */
export function spotRatioForRoute(input: Address, output: Address, route: PoolKey[], states: Map<string, V4SpotState | undefined>): SpotRatio | undefined {
  if (same(input, output)) return route.length === 0 ? { numerator: 1n, denominator: 1n } : undefined;
  if (route.length === 0 || route.length > 3) return undefined;
  let current = getAddress(input), ratio = { numerator: 1n, denominator: 1n };
  const seen = new Set([current.toLowerCase()]);
  for (const raw of route) {
    let key: PoolKey;
    try { key = validKey(raw); } catch { return undefined; }
    const state = states.get(poolIdOf(key));
    if (!state || state.sqrtPriceX96 <= 0n || state.liquidity <= 0n) return undefined;
    const square = state.sqrtPriceX96 * state.sqrtPriceX96;
    if (same(current, key.currency0)) {
      current = key.currency1;
      ratio = multiply(ratio, square, Q192);
    } else if (same(current, key.currency1)) {
      current = key.currency0;
      ratio = multiply(ratio, Q192, square);
    } else return undefined;
    if (seen.has(current.toLowerCase())) return undefined;
    seen.add(current.toLowerCase());
  }
  return same(current, output) ? ratio : undefined;
}

import { AbiCoder, Contract, getAddress, keccak256, toBeHex, ZeroAddress, type AbstractProvider } from "ethers";
import type { Address, BlockRef, DeploymentManifest, LiveMarket, PoolKey, ReadinessIssue, TokenMeta } from "./types";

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
export interface SpotValuation {
  basis: "v4-spot";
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

function validKey(key: PoolKey): PoolKey {
  const currency0 = getAddress(key.currency0) as Address, currency1 = getAddress(key.currency1) as Address;
  if (BigInt(currency0) >= BigInt(currency1) || same(currency0, ZeroAddress)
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
function multiply(a: SpotRatio, numerator: bigint, denominator: bigint): SpotRatio {
  // Cancel cross factors before multiplication. No floating-point conversion or
  // per-hop integer rounding is used, even when token decimals differ.
  const x = gcd(a.numerator, denominator), y = gcd(numerator, a.denominator);
  return { numerator: (a.numerator / x) * (numerator / y), denominator: (a.denominator / y) * (denominator / x) };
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

/**
 * Spot mark of recorded backing, including already-held strategy cash and its
 * pending split. It is not a redemption estimate, oracle, USD feed or price limit.
 */
export async function readSpotValuation(provider: AbstractProvider, manifest: DeploymentManifest, quote: TokenMeta,
  market: LiveMarket, block: BlockRef): Promise<SpotValuation> {
  const warnings: ReadinessIssue[] = [{ code: "SPOT_MARK_ONLY", message: "V4 spot marks exclude trading fees, price impact and execution limits; they are not trade or redemption quotes." }];
  const strategyCashQuote = market.accumulationCash + market.retirementCash + market.pending.accumulation + market.pending.retirement;
  const result: SpotValuation = { basis: "v4-spot", block: { ...block }, strategyCashQuote,
    assetValuesQuote: market.assets.map(() => undefined), warnings };
  const fail = (code: string, message: string) => { warnings.push({ code, message }); return result; };
  if (!same(quote.address, manifest.settlementToken) || market.assets.length !== market.collateral.length
    || market.assets.length > 10 || market.outstanding < 0n || strategyCashQuote < 0n
    || market.collateral.some((x) => x < 0n) || !Number.isInteger(market.token.decimals)
    || market.token.decimals < 0 || market.token.decimals > 36) {
    return fail("INVALID_VALUATION_INPUT", "Backing or settlement-token inputs are inconsistent; no valuation was produced.");
  }
  const keys: PoolKey[] = [];
  for (const asset of market.assets) {
    const route = market.routes[asset.address.toLowerCase()] ?? [];
    if (route.length <= 3) for (const key of route) {
      try { keys.push(validKey(key)); } catch { /* This asset remains unpriced below. */ }
    }
  }
  try { keys.push(validKey(market.pool)); } catch { /* Native pool mark remains unavailable. */ }
  let states = new Map<string, V4SpotState | undefined>();
  const manager = manifest.native.poolManager ?? manifest.native.manager;
  try {
    if ((await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) {
      return fail("VALUATION_CHAIN_MISMATCH", "RPC chain does not match the deployment; no valuation was produced.");
    }
  } catch { return fail("VALUATION_CHAIN_UNAVAILABLE", "RPC chain could not be verified; no valuation was produced."); }
  try {
    if (!manager || (manifest.chainId === 8453 && !same(manager, BASE_POOL_MANAGER))) throw new Error("PoolManager is not the configured supported deployment");
    states = await readV4SpotStates(provider, manager, keys, block);
  } catch {
    warnings.push({ code: "POOL_STATE_UNAVAILABLE", message: "Pool spot state could not be read from the configured V4 PoolManager at this block." });
  }
  market.assets.forEach((asset, i) => {
    const amount = market.collateral[i];
    if (amount === 0n || same(asset.address, quote.address)) {
      result.assetValuesQuote[i] = amount;
      return;
    }
    const path = market.routes[asset.address.toLowerCase()] ?? [];
    const ratio = spotRatioForRoute(quote.address, asset.address, path, states);
    if (ratio) result.assetValuesQuote[i] = amount * ratio.denominator / ratio.numerator;
    else warnings.push({ code: "ASSET_PRICE_UNAVAILABLE", message: `${asset.symbol}: no complete route with readable active V4 liquidity at this block.` });
  });
  if (result.assetValuesQuote.every((x) => x !== undefined)) {
    result.backingQuote = result.assetValuesQuote.reduce<bigint>((sum, x) => sum + x!, strategyCashQuote);
    if (market.outstanding > 0n) result.navQuote = result.backingQuote * 10n ** BigInt(market.token.decimals) / market.outstanding;
  }
  const poolRatio = spotRatioForRoute(market.token.address, quote.address, [market.pool], states);
  if (poolRatio) result.poolPriceQuote = 10n ** BigInt(market.token.decimals) * poolRatio.numerator / poolRatio.denominator;
  else warnings.push({ code: "NATIVE_SPOT_UNAVAILABLE", message: "The native share pool has no readable active liquidity for a current spot mark." });
  if ((market.unclaimedRevenue ?? 0n) > 0n) warnings.push({ code: "UNCLAIMED_FEES_EXCLUDED", message: "Native fees not yet delivered to the vault are excluded from backing until their actual treasury split is recorded." });
  try {
    const settledBlock = await provider.getBlock(block.number);
    if (!settledBlock?.hash || !same(settledBlock.hash, block.hash)) throw new Error("Block changed");
  } catch {
    result.assetValuesQuote = market.assets.map(() => undefined);
    delete result.backingQuote; delete result.navQuote; delete result.poolPriceQuote;
    warnings.push({ code: "VALUATION_BLOCK_UNAVAILABLE", message: "The snapshot block could not be confirmed; refresh before displaying spot marks." });
  }
  return result;
}

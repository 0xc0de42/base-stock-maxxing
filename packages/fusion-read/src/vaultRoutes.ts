import { Contract, getAddress, ZeroAddress, type AbstractProvider } from "ethers";
import type { Address, BlockRef, ExecutionRoute } from "./types";
import { BASE_POOL_MANAGER, readV4SpotStates, spotRatioForRoute, storedV3Spot, type SpotRatio } from "./spot";
import { decodeExecutionRoute } from "./executionRoutes";
import { ROUTE_TUPLE } from "./indexAbi";

export class UnregisteredVaultAsset extends Error {
  constructor() { super("No approved USDC route for this vault asset."); }
}

export type VaultRoute =
  | ExecutionRoute
  | { kind: "aerodrome"; pool: Address }
  | { kind: "index"; address: Address };

export const VAULT_EXECUTION_ABI = [
  "function settlementToken() view returns(address)", "function assetKind(address) view returns(uint8)",
  "function stockPool(address) view returns(address)", "function clankerTickSpacing(address) view returns(int24)",
  "function hook() view returns(address)",
  `function legacyRoute(address) view returns(${ROUTE_TUPLE})`,
];

export async function readVaultRoute(provider: AbstractProvider, factory: Address, executor: Address,
  quote: Address, asset: Address, block: BlockRef): Promise<VaultRoute> {
  if (asset.toLowerCase() === quote.toLowerCase()) return { kind: "v4", pools: [] };
  const at = { blockTag: block.number };
  const registry = new Contract(factory, ["function isVault(address) view returns(bool)"], provider);
  if (await registry.isVault(asset, at) === true) return { kind: "index", address: asset };
  const routes = new Contract(executor, VAULT_EXECUTION_ABI, provider);
  const kind: unknown = await routes.assetKind(asset, at);
  if (kind === 3n) return decodeExecutionRoute(await routes.legacyRoute(asset, at));
  if (kind === 1n) {
    const pool = getAddress(await routes.stockPool(asset, at)) as Address;
    if (pool !== ZeroAddress) return { kind: "aerodrome", pool };
  }
  if (kind === 2n) {
    const [spacing, hook] = await Promise.all([routes.clankerTickSpacing(asset, at), routes.hook(at)]);
    const tickSpacing = Number(spacing), hooks = getAddress(hook) as Address;
    if (tickSpacing > 0 && tickSpacing <= 32767 && hooks !== ZeroAddress) {
      const [currency0, currency1] = BigInt(quote) < BigInt(asset) ? [quote, asset] : [asset, quote];
      return { kind: "v4", pools: [{ currency0, currency1, tickSpacing, fee: 0, hooks }] };
    }
  }
  throw new UnregisteredVaultAsset();
}

export async function vaultMarketRatio(provider: AbstractProvider, quote: Address, asset: Address,
  route: Exclude<VaultRoute, { kind: "index" }>, block: BlockRef): Promise<SpotRatio | undefined> {
  if (quote.toLowerCase() === asset.toLowerCase()) return { numerator: 1n, denominator: 1n };
  if (route.kind === "v3") return storedV3Spot(provider, route, block);
  if (route.kind === "v4") return spotRatioForRoute(quote, asset, route.pools, await readV4SpotStates(provider, BASE_POOL_MANAGER, route.pools, block));
  const pool = new Contract(route.pool, ["function slot0() view returns(uint160 sqrtPriceX96)", "function liquidity() view returns(uint128)"], provider);
  const at = { blockTag: block.number };
  const [sqrt, liquidity] = await Promise.all([pool.slot0(at), pool.liquidity(at)]);
  if (typeof sqrt !== "bigint" || typeof liquidity !== "bigint" || !sqrt || !liquidity) return undefined;
  const square = sqrt * sqrt;
  return BigInt(quote) < BigInt(asset) ? { numerator: square, denominator: 1n << 192n } : { numerator: 1n << 192n, denominator: square };
}

import { Contract, Interface, type AbstractProvider } from "ethers";
import route from "../../../config/base-usdt-route.json";
import type { Address, DeploymentManifest } from "./types";
import { sameAddress } from "./units";

export const usdtInterface = new Interface([
  "function factory() view returns(address)",
  "function USDT() view returns(address)",
  "function USDC() view returns(address)",
  "function POOL() view returns(address)",
  "function FEE() view returns(uint24)",
  "function SWAP_ROUTER() view returns(address)",
  "function depositUsdt(address vault,uint256 shares,uint256 quoteBudget,uint256 maxUsdt,uint256 deadline) returns(uint256 spent)",
  "function redeemUsdt(address vault,uint256 shares,uint256 minUsdt,uint256 deadline) returns(uint256 received)",
]);

export async function verifyUsdtRoute(provider: AbstractProvider, manifest: DeploymentManifest, blockTag: number) {
  const router = manifest.usdtRouter;
  if (!router) throw new Error("This deployment has no reviewed USDT router.");
  if (!sameAddress(manifest.settlementToken, route.usdc))
    throw new Error("USDT conversion requires Base USDC settlement.");
  const at = { blockTag };
  const contract = new Contract(router, usdtInterface, provider);
  const swap = new Contract(route.swapRouter, ["function factory() view returns(address)"], provider);
  const v3 = new Contract(
    route.v3Factory,
    ["function getPool(address,address,uint24) view returns(address)"],
    provider,
  );
  const pool = new Contract(
    route.pool,
    [
      "function token0() view returns(address)",
      "function token1() view returns(address)",
      "function fee() view returns(uint24)",
      "function liquidity() view returns(uint128)",
    ],
    provider,
  );
  const [
    factory,
    usdt,
    usdc,
    reportedPool,
    fee,
    swapRouter,
    swapFactory,
    canonicalPool,
    token0,
    token1,
    poolFee,
    liquidity,
  ] = await Promise.all([
    contract.factory(at),
    contract.USDT(at),
    contract.USDC(at),
    contract.POOL(at),
    contract.FEE(at),
    contract.SWAP_ROUTER(at),
    swap.factory(at),
    v3.getPool(route.usdt, route.usdc, route.fee, at),
    pool.token0(at),
    pool.token1(at),
    pool.fee(at),
    pool.liquidity(at),
  ]);
  if (
    !sameAddress(factory, manifest.contracts.factory) ||
    !sameAddress(usdt, route.usdt) ||
    !sameAddress(usdc, route.usdc) ||
    !sameAddress(reportedPool, route.pool) ||
    !sameAddress(canonicalPool, route.pool) ||
    !sameAddress(token0, route.usdc) ||
    !sameAddress(token1, route.usdt) ||
    !sameAddress(swapRouter, route.swapRouter) ||
    !sameAddress(swapFactory, route.v3Factory) ||
    Number(fee) !== route.fee ||
    Number(poolFee) !== route.fee
  )
    throw new Error("The USDT router or pool differs from the reviewed Base route.");
  if (!liquidity) throw new Error("The USDT conversion pool has no active liquidity.");
  return { router, usdt: route.usdt as Address };
}

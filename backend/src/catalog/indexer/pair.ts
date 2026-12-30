import { zeroAddress } from "viem";
import { type PairType } from "@fusion/catalog-contracts";
import { BASE_USDC, BASKET_WETH } from "../../../../packages/fusion-read/src/routeQuotes";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function pairTypeOf(currency: string): PairType {
  if (currency === zeroAddress) return "ETH";
  if (same(currency, BASE_USDC)) return "USDC";
  return same(currency, BASKET_WETH) ? "WETH" : "OTHER";
}

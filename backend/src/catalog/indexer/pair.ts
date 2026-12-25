import { AbiCoder, id } from "ethers";
import { none, some, type Option, type PairType } from "@fusion/catalog-contracts";
import { BASE_POSITION_MANAGER } from "../../../../packages/fusion-read/src/clankerRegistration";
import { BASE_USDC, BASKET_WETH } from "../../../../packages/fusion-read/src/routeQuotes";
import { tryDecode } from "../../decode";

const coder = AbiCoder.defaultAbiCoder();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const positions = id("positions(uint256)").slice(0, 10);

export function pairTypeOf(currency: string): PairType {
  if (same(currency, BASE_USDC)) return "USDC";
  return same(currency, BASKET_WETH) ? "WETH" : "OTHER";
}

/** The call that reads a pre-v4 launch's Uniswap v3 LP position. */
export function positionCall(positionId: string): { to: string; data: string } {
  return { to: BASE_POSITION_MANAGER, data: positions + coder.encode(["uint256"], [positionId]).slice(2) };
}

/** None when the position does not hold the launched token. */
export function positionPairType(token: string, result: unknown): Option<PairType> {
  if (typeof result !== "string") return none();
  return tryDecode(() => {
    const [, , token0, token1] = coder.decode(["uint96", "address", "address", "address"], result);
    if (same(token0, token)) return some(pairTypeOf(token1));
    return same(token1, token) ? some(pairTypeOf(token0)) : none();
  });
}

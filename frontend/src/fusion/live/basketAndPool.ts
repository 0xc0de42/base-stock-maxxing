import type { LiveBackend } from "./backend";
import type { Address, LiveMarket, TokenMeta } from "./types";
import { parseTokenAmount, requireRaw } from "./units";

export type BasketAndPoolKind = "depositInKind" | "redeemInKind" | "poolBuy" | "poolSell";

export function prepareBasketAndPoolAction(
  backend: LiveBackend,
  account: Address,
  market: LiveMarket,
  quote: TokenMeta,
  kind: BasketAndPoolKind,
  input: string,
  slippage: string,
) {
  const token = kind === "poolBuy" ? quote : market.token;
  const raw = requireRaw(parseTokenAmount(input, token.decimals), token.symbol + " amount");
  if (kind === "depositInKind" || kind === "redeemInKind") {
    // The backend binds each asset and strategy cash limit to its onchain preview.
    return backend.prepareAction(account, { kind, vault: market.vault, shares: raw });
  }
  const bps = parseTokenAmount(slippage, 2);
  if (bps > 2000n) throw new Error("Pool slippage must be between 0% and 20%.");
  return backend.quoteAction(account, { kind, vault: market.vault, amountIn: raw, minOut: 0n }, Number(bps));
}

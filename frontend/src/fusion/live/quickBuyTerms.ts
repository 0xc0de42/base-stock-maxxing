import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { QuickBuyIntent } from "../ports";
import { checkRawAmount, parseTokenAmount, type AmountFailure, type InputFailure } from "./units";

const MAX_SLIPPAGE_BPS = 2000n;

/** Checks the saved amount and slippage of a quick buy before the wallet is asked for anything. */
export function checkQuickBuyTerms({
  amount,
  slippage,
}: Pick<QuickBuyIntent, "amount" | "slippage">): Result<void, AmountFailure | InputFailure<"SLIPPAGE_TOO_HIGH">> {
  const usdc = parseTokenAmount(amount, 6);
  if (usdc.kind === "error") return usdc;
  const spend = checkRawAmount(usdc.value, "USDC amount");
  if (spend.kind === "error") return spend;
  const slippageBps = parseTokenAmount(slippage, 2);
  if (slippageBps.kind === "error") return slippageBps;
  if (slippageBps.value > MAX_SLIPPAGE_BPS)
    return err({ code: "SLIPPAGE_TOO_HIGH", message: "Slippage must be 20% or less." });
  return ok(undefined);
}

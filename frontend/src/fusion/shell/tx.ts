"use client";
import { useState } from "react";
import type { Params } from "../core";
import type { TxButtonState } from "../ui/Button";
import type { Ctx, Ui } from "./context";

export const txBusy = (state: TxButtonState) =>
  [
    "validating",
    "approving",
    "approval_confirming",
    "simulating",
    "writing",
    "confirming",
  ].includes(state);

export function txLabel(ui: Ui, state: TxButtonState, idle: string) {
  return state === "idle" || state === "success" || state === "failed"
    ? idle
    : ui.t(`tx.${state}`);
}

// Contract reverts (custom errors and factory reason strings) mapped to readable copy.
const REVERT_COPY: Array<[RegExp, string]> = [
  [/Slippage/, "err.slippage"],
  [/PriceDeviation/, "err.priceDeviation"],
  [/PriceUnavailable/, "err.twapNeeded"],
  [/TradeTooLarge/, "err.tradeTooLarge"],
  [/Inactive/, "err.inactive"],
  [/InvalidAmount/, "err.invalidAmount"],
  [/BalanceMismatch/, "err.balanceMismatch"],
  [/revert/i, "err.reverted"],
];

function errorText(ui: Ui, error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("err.")) return ui.t(message);
  if (/user rejected|denied|rejected the request/i.test(message))
    return ui.t("err.rejected");
  const match = REVERT_COPY.find(([pattern]) => pattern.test(message));
  return ui.t(match ? match[1] : "err.generic");
}

export function useTx(ctx: Ctx) {
  const [state, setState] = useState<TxButtonState>("idle");
  const run = async (
    action: (onStep: (step: TxButtonState) => void) => Promise<unknown>,
    successKey: string,
    params?: Params,
  ) => {
    if (txBusy(state)) return;
    setState("validating");
    try {
      await action(setState);
      setState("success");
      ctx.notify.success(ctx.ui.t(successKey, params));
      await ctx.refresh();
    } catch (error) {
      setState("failed");
      ctx.notify.error(errorText(ctx.ui, error));
    }
  };
  return { state, run };
}

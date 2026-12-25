"use client";
import { useState } from "react";
import { Alert } from "@/src/ui";
import { Field, Panel, Select } from "./components";
import { ReviewedMarketAction, type MarketActionHost } from "./ReviewedMarketAction";
import type { Address, LiveMarket } from "./types";
import { parseTokenAmount, requireRaw } from "./units";

export function UsdtMarketActions({ market, ...host }: MarketActionHost & { market: LiveMarket }) {
  const [side, setSide] = useState("deposit");
  const [shares, setShares] = useState("");
  const [budget, setBudget] = useState("");
  const [cap, setCap] = useState("");
  const [slippage, setSlippage] = useState("1");
  const deposit = side === "deposit";
  const prepare = (account: Address) => {
    const common = {
      vault: market.vault,
      shares: requireRaw(parseTokenAmount(shares, market.token.decimals), "Shares"),
    };
    if (deposit)
      return host.backend.prepareAction(account, {
        ...common,
        kind: "depositUsdt",
        quoteBudget: requireRaw(parseTokenAmount(budget, 6), "USDC budget"),
        maxUsdt: requireRaw(parseTokenAmount(cap, 6), "Maximum USDT"),
      });
    const bps = parseTokenAmount(slippage, 2);
    if (bps > 2000n) throw new Error("Withdrawal slippage must be between 0% and 20%.");
    return host.backend.quoteAction(account, { ...common, kind: "redeemUsdt", minUsdt: 0n }, Number(bps));
  };
  return (
    <Panel title="USDT deposit and withdrawal">
      {!host.backend.manifest.usdtRouter ? (
        <Alert tone="warning">This deployment has no reviewed USDT router.</Alert>
      ) : (
        <ReviewedMarketAction {...host} prepare={prepare} vault={market.vault}>
          <Select label="USDT action" value={side} onChange={setSide}>
            <option value="deposit">Deposit USDT</option>
            <option value="withdraw">Withdraw USDT</option>
          </Select>
          <Field
            label={`Shares to ${deposit ? "mint" : "redeem"} (${market.token.symbol})`}
            value={shares}
            onChange={setShares}
          />
          {deposit ? (
            <>
              <Field
                label="Basket purchase budget (USDC)"
                value={budget}
                onChange={setBudget}
                hint="Unused USDC is converted back to USDT."
              />
              <Field label="Maximum gross input (USDT)" value={cap} onChange={setCap} />
            </>
          ) : (
            <Field label="Withdrawal slippage (%)" value={slippage} onChange={setSlippage} />
          )}
        </ReviewedMarketAction>
      )}
    </Panel>
  );
}

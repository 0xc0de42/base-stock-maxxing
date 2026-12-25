"use client";
import { useState } from "react";
import { prepareBasketAndPoolAction, type BasketAndPoolKind } from "./basketAndPool";
import { Field, Panel, Select } from "./components";
import { ReviewedMarketAction, type MarketActionHost } from "./ReviewedMarketAction";
import type { LiveMarket } from "./types";

export function BasketAndPoolActions({ market, ...host }: MarketActionHost & { market: LiveMarket }) {
  const [kind, setKind] = useState<BasketAndPoolKind>("depositInKind");
  const [input, setInput] = useState("");
  const [slippage, setSlippage] = useState("1");
  const pool = kind === "poolBuy" || kind === "poolSell";
  const token = kind === "poolBuy" ? host.snapshot.quote : market.token;
  const label = {
    depositInKind: "Shares to mint",
    redeemInKind: "Shares to redeem",
    poolBuy: "Amount to spend",
    poolSell: "Shares to sell",
  }[kind];
  return (
    <Panel title="Basket and pool">
      <ReviewedMarketAction
        {...host}
        vault={market.vault}
        prepare={(account) =>
          prepareBasketAndPoolAction(host.backend, account, market, host.snapshot.quote, kind, input, slippage)
        }
      >
        <Select
          label="Basket or pool action"
          value={kind}
          onChange={(value) => {
            setKind(value as BasketAndPoolKind);
            setInput("");
          }}
        >
          <option value="depositInKind">Mint shares in kind</option>
          <option value="redeemInKind">Redeem shares in kind</option>
          <option value="poolBuy">Buy shares from the pool</option>
          <option value="poolSell">Sell shares to the pool</option>
        </Select>
        <Field label={label + " (" + token.symbol + ")"} value={input} onChange={setInput} />
        {pool ? (
          <Field label="Pool slippage limit (%)" value={slippage} onChange={setSlippage} />
        ) : (
          <p className="text-xs text-neutral-400">
            The vault preview sets the exact basket and strategy cash
            {kind === "depositInKind" ? " contribution caps." : " redemption minimums."}
          </p>
        )}
      </ReviewedMarketAction>
    </Panel>
  );
}

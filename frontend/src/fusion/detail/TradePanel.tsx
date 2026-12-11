"use client";
import { useState } from "react";
import { ArrowRightLeft, ChevronDown } from "lucide-react";
import { Alert, Input } from "@/src/ui";
import {
  backing,
  BPS,
  decimalText,
  type IndexState,
  low,
  parseAmount,
  pctToBps,
  quoteMint,
  quotePool,
  quoteRedeem,
  type Route,
  sharesForBudget,
  type Side,
  taxActive,
  toNum,
} from "../core";
import type { Ctx } from "../shell/context";
import { assetName } from "../shell/labels";
import { txBusy, txLabel, useTx } from "../shell/tx";
import { TxButton } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { cx } from "../ui/classNames";
import { Panel } from "../ui/Panel";
import { Row } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { ACCENT_BORDER, ACCENT_TEXT, R_CTRL } from "../ui/tokens";

export function TradePanel({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, snap, wallet } = ctx;
  const [side, setSide] = useState<Side>("buy");
  const [input, setInput] = useState("100");
  const [slippage, setSlippage] = useState<"0.5" | "1" | "2">("1");
  const [route, setRoute] = useState<Route>("pool");
  const [legsOpen, setLegsOpen] = useState(false);
  const tx = useTx(ctx);
  const slip = BigInt(pctToBps(slippage));
  const amount = parseAmount(input);
  const held = snap.user?.shares[low(index.token)] ?? 0n;
  const usdBalance = snap.user?.usd ?? 0n;
  const vault =
    side === "buy"
      ? quoteMint(
          snap,
          index,
          sharesForBudget(snap, index, (amount * BPS) / (BPS + slip)),
        )
      : quoteRedeem(snap, index, amount);
  const pool = quotePool(snap, index, side, amount);
  const vaultOut = side === "buy" ? vault.shares : vault.usd;
  const poolOut = side === "buy" ? pool.shares : pool.usd;
  const vaultOk = !vault.issue && vaultOut > 0n;
  const poolOk = !pool.issue && poolOut > 0n;
  const out = route === "vault" ? vaultOut : poolOut;
  const ok = route === "vault" ? vaultOk : poolOk;
  const alt: Route = route === "vault" ? "pool" : "vault";
  const altOut = alt === "vault" ? vaultOut : poolOut;
  const altOk = alt === "vault" ? vaultOk : poolOk;
  const gain = altOk && ok ? toNum(altOut) / toNum(out) - 1 : 0;
  const minOut = (out * (BPS - slip)) / BPS;
  const active = taxActive(index, ctx.now);
  const over =
    side === "buy"
      ? amount > usdBalance && !!snap.user
      : amount > held && !!snap.user;
  const issue =
    amount === 0n ? "amount" : route === "vault" ? vault.issue : pool.issue;
  const nav = backing(snap, index).nav;
  const liveBlocked =
    snap.mode === "live" && (route === "pool" || !snap.routerReady);
  const ready = wallet.isConnected && !wallet.isWrongNetwork;
  const fmtOut = (value: bigint) =>
    side === "buy"
      ? `${ui.f.shares(toNum(value))} ${index.symbol}`
      : ui.f.usd(toNum(value));
  const rate =
    side === "buy"
      ? out > 0n
        ? toNum(amount) / toNum(out)
        : 0
      : amount > 0n
        ? toNum(out) / toNum(amount)
        : 0;
  const cta = !wallet.isConnected
    ? ui.t("wallet.connect")
    : wallet.isWrongNetwork
      ? ui.t("wallet.switch")
      : route === "vault"
        ? side === "buy"
          ? ui.t("trade.mintCta", { ticker: index.symbol })
          : ui.t("trade.redeemCta")
        : side === "buy"
          ? ui.t("trade.poolBuyCta", { ticker: index.symbol })
          : ui.t("trade.poolSellCta", { ticker: index.symbol });
  const submit = async () => {
    if (!wallet.isConnected) return ctx.connect();
    if (wallet.isWrongNetwork) return ctx.switchNetwork();
    if (route === "vault" && side === "buy")
      return tx.run(
        (step) => ctx.backend.mint(index, vault.shares, amount, step),
        "toast.minted",
        { shares: ui.f.shares(toNum(vault.shares)), ticker: index.symbol },
      );
    if (route === "vault")
      return tx.run(
        (step) => ctx.backend.redeem(index, amount, minOut, step),
        "toast.redeemed",
        { usd: ui.f.usd(toNum(vault.usd)) },
      );
    return tx.run(
      (step) => ctx.backend.poolTrade(index, side, amount, minOut, step),
      side === "buy" ? "toast.bought" : "toast.sold",
      { ticker: index.symbol },
    );
  };
  const presets =
    side === "buy"
      ? ["50", "100", "500", "1000"]
      : held > 0n
        ? [25n, 50n, 75n, 100n].map((pct) => decimalText((held * pct) / 100n))
        : ["10", "50", "100", "500"];
  const presetLabels =
    side === "buy"
      ? presets
      : held > 0n
        ? ["25%", "50%", "75%", ui.t("trade.max")]
        : presets;
  const detail = (id: Route) => {
    const quote = id === "vault" ? vault : pool;
    if (quote.issue && amount > 0n) return ui.t(`issue.${quote.issue}`);
    if (id === "vault")
      return ui.t(
        side === "buy" ? "route.vaultBuyDetail" : "route.vaultSellDetail",
        { impact: ui.f.pct(vault.impact, false) },
      );
    return ui.t("route.poolDetail", {
      tax: ui.f.bps(
        active
          ? side === "buy"
            ? index.cfg.buyTaxBps
            : index.cfg.sellTaxBps
          : 0,
      ),
      impact: ui.f.pct(Math.max(0, pool.impact), false),
    });
  };
  const switchSide = (next: Side) => {
    setSide(next);
    setInput(
      next === "buy" ? "100" : held > 0n ? decimalText(held / 2n) : "10",
    );
    setRoute("pool");
  };
  return (
    <Panel className="space-y-3">
      <div
        role="group"
        aria-label={ui.t("trade.title")}
        className={cx(
          "grid grid-cols-2 gap-1 border border-white/10 bg-black/40 p-1",
          R_CTRL,
        )}
      >
        {(["buy", "sell"] as Side[]).map((id) => (
          <button
            key={id}
            type="button"
            aria-pressed={side === id}
            onClick={() => switchSide(id)}
            className={cx(
              "min-h-[40px] rounded-[calc(var(--fusion-radius-sm,9px)-2px)] text-sm font-bold transition-colors",
              side === id
                ? id === "buy"
                  ? ui.buyClass
                  : ui.sellClass
                : "text-[#D4D4D4] hover:text-white",
            )}
          >
            {ui.t(`trade.${id}`)}
          </button>
        ))}
      </div>
      <div>
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="fusion-trade-amount"
            className="text-xs text-[#9BA19A]"
          >
            {side === "buy"
              ? ui.t("trade.spendLabel")
              : ui.t("trade.sharesLabel")}
          </label>
          {snap.user ? (
            <span className="font-mono text-xs text-[#9BA19A]">
              {ui.t("trade.balance", {
                value:
                  side === "buy"
                    ? ui.f.usd(toNum(usdBalance))
                    : `${ui.f.shares(toNum(held))} ${index.symbol}`,
              })}
            </span>
          ) : null}
        </div>
        <div className="mt-1 flex items-center gap-2">
          <Input
            id="fusion-trade-amount"
            inputMode="decimal"
            autoComplete="off"
            value={input}
            onChange={(event) => setInput(event.target.value)}
          />
          <span className="shrink-0 text-sm font-semibold">
            {side === "buy" ? ui.t("unit.usd") : index.symbol}
          </span>
        </div>
      </div>
      <div className="grid grid-cols-4 gap-2">
        {presets.map((value, i) => (
          <button
            key={i}
            type="button"
            onClick={() => setInput(value)}
            className={cx(
              "min-h-[36px] border font-mono text-xs font-semibold",
              R_CTRL,
              value === input
                ? cx(ACCENT_BORDER, ACCENT_TEXT)
                : "border-white/15 text-[#D4D4D4] hover:border-white/30",
            )}
          >
            {presetLabels[i]}
          </button>
        ))}
      </div>
      <div className={cx("border border-white/10 bg-black/40 p-3", R_CTRL)}>
        <div className="flex items-center justify-between gap-2 text-xs text-[#9BA19A]">
          <span>{ui.t("trade.receive")}</span>
          <span className="font-semibold text-[#D4D4D4]">
            {ui.t(`route.${route}`)}
          </span>
        </div>
        <p className="mt-1 break-words font-mono text-xl font-bold">
          {ok ? `≈ ${fmtOut(out)}` : "—"}
        </p>
        <p className="mt-0.5 text-xs leading-5 text-[#9BA19A]">
          {detail(route)}
        </p>
      </div>
      <button
        type="button"
        onClick={() => setRoute(alt)}
        className={cx(
          "flex w-full items-center justify-between gap-3 border border-dashed px-3 py-2 text-left transition-colors",
          R_CTRL,
          gain > 0.001
            ? ACCENT_BORDER
            : "border-white/15 hover:border-white/30",
        )}
      >
        <span className="min-w-0">
          <span className="block text-xs font-semibold">
            {ui.t(
              alt === "vault" ? `route.alt.vault.${side}` : "route.alt.pool",
              { value: altOk ? fmtOut(altOut) : "—" },
            )}
          </span>
          <span className="block text-[11px] leading-4 text-[#9BA19A]">
            {detail(alt)}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {gain > 0.001 ? (
            <Chip tone="accent">
              {ui.t("route.better", { pct: ui.f.pct(gain, false) })}
            </Chip>
          ) : null}
          <ArrowRightLeft
            aria-hidden="true"
            className="h-4 w-4 text-[#9BA19A]"
          />
        </span>
      </button>
      <dl className="text-sm">
        <Row
          label={
            side === "buy" ? ui.t("trade.rateBuy") : ui.t("trade.rateSell")
          }
          value={rate > 0 ? ui.f.price(rate) : "—"}
        />
        <Row label={ui.t("trade.navRef")} value={ui.f.price(nav)} />
        {side === "buy" && route === "vault" ? (
          <Row
            label={ui.t("trade.maxPay")}
            value={amount > 0n ? ui.f.usd(toNum(amount)) : "—"}
          />
        ) : (
          <Row
            label={ui.t("trade.minimum")}
            value={out > 0n ? fmtOut(minOut) : "—"}
          />
        )}
        {route === "vault" ? (
          <Row
            label={ui.t("trade.treasuryShare")}
            value={ui.f.usd(toNum(vault.acc + vault.ret))}
          />
        ) : (
          <Row
            label={ui.t("trade.taxPaid")}
            value={`${ui.f.shares(toNum(pool.tax))} ${index.symbol}`}
          />
        )}
      </dl>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-[#9BA19A]">{ui.t("trade.slippage")}</span>
        <div className="w-full max-w-[220px]">
          <Segmented
            value={slippage}
            label={ui.t("trade.slippage")}
            small
            onChange={setSlippage}
            options={[
              { id: "0.5", label: "0.5%" },
              { id: "1", label: "1%" },
              { id: "2", label: "2%" },
            ]}
          />
        </div>
      </div>
      {route === "vault" && vault.legs.length ? (
        <div className={cx("border border-white/10", R_CTRL)}>
          <button
            type="button"
            onClick={() => setLegsOpen(!legsOpen)}
            className="flex min-h-[40px] w-full items-center justify-between gap-2 px-3 text-left text-xs font-semibold text-[#D4D4D4]"
          >
            <span>{ui.t("trade.legs", { n: vault.legs.length })}</span>
            <ChevronDown
              aria-hidden="true"
              className={cx(
                "h-4 w-4 shrink-0 transition-transform",
                legsOpen && "rotate-180",
              )}
            />
          </button>
          {legsOpen ? (
            <ul className="divide-y divide-white/10 border-t border-white/10 px-3">
              {vault.legs.map((leg) => (
                <li
                  key={leg.asset}
                  className="flex items-center justify-between gap-2 py-1.5 text-xs"
                >
                  <span className="min-w-0 break-words">
                    {assetName(ui, snap.assets[low(leg.asset)]) === "—"
                      ? ui.t("unit.usd")
                      : assetName(ui, snap.assets[low(leg.asset)])}
                  </span>
                  <span className="shrink-0 font-mono text-[#9BA19A]">
                    {ui.f.qty(toNum(leg.amount))} ·{" "}
                    {leg.usd === null ? "—" : ui.f.usd(toNum(leg.usd))}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {over ? (
        <Alert tone="warning">
          {side === "buy" ? ui.t("err.balanceUsd") : ui.t("err.balanceShares")}
        </Alert>
      ) : null}
      {liveBlocked ? (
        <Alert tone="info">
          {route === "pool" ? ui.t("err.poolUnavailable") : ui.t("err.needsRouter")}
        </Alert>
      ) : null}
      <TxButton
        data-fusion-btn="primary"
        state={tx.state}
        idleLabel={cta}
        data-fusion-fill={ready ? side : undefined}
        style={ready ? (side === "buy" ? ui.buyFill : ui.sellFill) : undefined}
        className="h-auto min-h-[48px] w-full whitespace-normal py-2"
        disabled={ready && (!!issue || over || liveBlocked || txBusy(tx.state))}
        onClick={submit}
      >
        {txLabel(ui, tx.state, cta)}
      </TxButton>
      <p className="text-xs leading-5 text-[#9BA19A]">
        {route === "vault"
          ? side === "buy"
            ? ui.t("trade.noteMint")
            : ui.t("trade.noteRedeem")
          : ui.t("trade.notePool")}
      </p>
    </Panel>
  );
}

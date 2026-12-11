"use client";
import type { ReactNode } from "react";
import { StatusBadge } from "@/src/ui";
import {
  backing,
  type IndexState,
  poolPrice,
  premiumOf,
  shortAddress,
  taxActive,
  taxEnds,
  toNum,
} from "../core";
import type { Ctx } from "../shell/context";
import { Crumb } from "../shell/Crumb";
import { toneText } from "../shell/format";
import { indexName } from "../shell/labels";
import { cx } from "../ui/classNames";
import { TickerMark } from "../ui/TickerMark";
import { ACCENT_TEXT, R_CTRL, R_PANEL } from "../ui/tokens";
import { BuyersStrip } from "./BuyersStrip";
import { RevenuePanel } from "./RevenuePanel";
import { TradePanel } from "./TradePanel";
import { VaultPanel } from "./VaultPanel";

const marketCap = (index: IndexState) =>
  poolPrice(index) * toNum(index.outstanding);

function Metric({
  label,
  value,
  hint,
  valueClass,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  valueClass?: string;
}) {
  return (
    <div className="min-w-0 bg-[#0A0C0B] p-3">
      <dt className="text-[11px] text-[#7C827C]">{label}</dt>
      <dd
        className={cx(
          "mt-1 break-words font-mono text-base font-bold leading-tight",
          valueClass,
        )}
      >
        {value}
      </dd>
      {hint ? (
        <dd className="mt-0.5 text-[11px] leading-4 text-[#9BA19A]">{hint}</dd>
      ) : null}
    </div>
  );
}

export function DetailView({
  ctx,
  index,
  onBack,
}: {
  ctx: Ctx;
  index: IndexState;
  onBack: () => void;
}) {
  const { ui, snap, now } = ctx;
  const b = backing(snap, index);
  const price = poolPrice(index);
  const premium = premiumOf(snap, index);
  const active = taxActive(index, now);
  const ends = taxEnds(index);
  const change = index.change ?? 0;
  return (
    <div className="space-y-4">
      <Crumb ctx={ctx} here={index.symbol} onUp={onBack} />
      <section
        className={cx(
          R_PANEL,
          "border border-white/[0.08] bg-[#0A0C0B] p-4 sm:p-5",
        )}
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <TickerMark symbol={index.symbol} large />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xl font-black leading-tight sm:text-2xl">
                  {index.symbol}
                </h2>
                <StatusBadge tone="success">{ui.t("status.live")}</StatusBadge>
              </div>
              <p className="break-words text-sm text-[#D4D4D4]">
                {indexName(ui, index)}
              </p>
              <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-[#7C827C]">
                <span>
                  {ui.t("market.ca", { address: shortAddress(index.token) })}
                </span>
                {index.launchedAt ? (
                  <span>
                    {ui.t("market.age", {
                      time: ui.f.duration(now - index.launchedAt),
                    })}
                  </span>
                ) : null}
                {index.holders ? (
                  <span>
                    {ui.t("stat.holders", { n: ui.f.int(index.holders) })}
                  </span>
                ) : null}
              </p>
            </div>
          </div>
          <div className="text-right">
            <p className="font-mono text-2xl font-black leading-tight sm:text-3xl">
              {ui.f.price(price)}
            </p>
            <p
              className={cx(
                "font-mono text-sm font-semibold",
                toneText(ui, change),
              )}
            >
              {ui.f.pct(change)} {ui.t("stat.24h")}
            </p>
          </div>
        </div>
        {index.themeKey ? (
          <p className="mt-3 text-sm leading-6 text-[#9BA19A]">
            {ui.t(index.themeKey)}
          </p>
        ) : null}
        <dl
          className={cx(
            "mt-4 grid grid-cols-2 gap-px overflow-hidden border border-white/[0.06] bg-white/[0.06] sm:grid-cols-4",
            R_CTRL,
          )}
        >
          <Metric
            label={ui.t("stat.mcap")}
            value={ui.f.usd(marketCap(index))}
            hint={ui.t("stat.supplyHint", {
              n: ui.f.shares(toNum(index.outstanding)),
            })}
          />
          <Metric
            label={ui.t("stat.backing")}
            value={ui.f.usd(b.total)}
            valueClass={ACCENT_TEXT}
            hint={
              index.vaultGrowth === undefined
                ? undefined
                : ui.t("vault.growth", { pct: ui.f.pct(index.vaultGrowth) })
            }
          />
          <Metric
            label={ui.t("stat.nav")}
            value={ui.f.price(b.nav)}
            hint={ui.t("chip.premium", { value: ui.f.pct(premium) })}
          />
          <Metric
            label={ui.t("stat.tax")}
            value={ui.t("stat.taxValue", {
              buy: ui.f.bps(index.cfg.buyTaxBps),
              sell: ui.f.bps(index.cfg.sellTaxBps),
            })}
            hint={
              ends === 0
                ? undefined
                : active
                  ? ui.t("revenue.endsIn", { time: ui.f.duration(ends - now) })
                  : ui.t("chip.taxEnded")
            }
          />
        </dl>
      </section>
      <BuyersStrip ctx={ctx} index={index} />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 lg:col-start-2 lg:row-start-1">
          <div className="lg:sticky lg:top-24">
            <TradePanel ctx={ctx} index={index} />
          </div>
        </div>
        <div className="min-w-0 space-y-4 lg:col-start-1 lg:row-start-1">
          <VaultPanel ctx={ctx} index={index} />
          <RevenuePanel ctx={ctx} index={index} />
        </div>
      </div>
    </div>
  );
}

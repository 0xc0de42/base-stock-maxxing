"use client";
import { assetPrice, assetValue, backing, type IndexState, isUsd, low, toNum } from "../core";
import type { Ctx } from "../shell/context";
import { toneText } from "../shell/format";
import { assetName } from "../shell/labels";
import { cx } from "../ui/classNames";
import { Panel } from "../ui/Panel";
import { SecNo } from "../ui/SectionTitle";
import { ACCENT_TEXT, SHADES, TEXT_MUTED } from "../ui/tokens";
import { TreasuryPanel } from "./TreasuryPanel";

function BasketBar({ weights }: { weights: number[] }) {
  return (
    <div
      aria-hidden="true"
      data-fusion-bar=""
      className="flex h-2 w-full gap-[3px] overflow-hidden rounded-full"
    >
      {weights.map((weight, i) => (
        <div
          key={i}
          className={SHADES[i % SHADES.length]}
          style={{ width: `${Math.max(weight * 100, 1.5)}%` }}
        />
      ))}
    </div>
  );
}

export function VaultPanel({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, snap } = ctx;
  const b = backing(snap, index);
  const order = index.assets
    .map((asset, i) => ({ asset, i }))
    .sort((a, z) => b.weights[z.i] - b.weights[a.i]);
  return (
    <Panel>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-base font-bold">
            <SecNo n={2} />
            {ui.t("vault.title")}
          </h3>
          <p className="mt-0.5 text-xs leading-5 text-[#9BA19A]">
            {ui.t("vault.hint")}
          </p>
        </div>
        <p
          className={cx(
            "font-mono text-2xl font-black leading-tight",
            ACCENT_TEXT,
          )}
        >
          {ui.f.usd(b.total)}
        </p>
      </div>
      <div className="mt-4">
        <BasketBar weights={b.weights} />
      </div>
      <ul className="mt-3 divide-y divide-white/[0.06]">
        {order.map(({ asset, i }) => {
          const info = snap.assets[low(asset)];
          const value = toNum(assetValue(snap, asset, index.collateral[i]));
          return (
            <li
              key={asset}
              className="flex items-center justify-between gap-3 py-2 text-sm"
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className={cx(
                    "h-2.5 w-2.5 shrink-0 rounded-[3px]",
                    SHADES[i % SHADES.length],
                  )}
                />
                <span className="min-w-0">
                  <span className="block break-words font-semibold">
                    {isUsd(snap, asset)
                      ? ui.t("unit.usd")
                      : assetName(ui, info)}
                  </span>
                  <span className="block font-mono text-[11px] text-[#9BA19A]">
                    {ui.t("vault.held", {
                      qty: ui.f.qty(toNum(index.collateral[i])),
                      price: ui.f.price(assetPrice(snap, asset)),
                    })}
                  </span>
                </span>
              </span>
              <span className="shrink-0 text-right font-mono text-xs">
                <span className="block font-semibold">{ui.f.usd(value)}</span>
                <span className="text-[#9BA19A]">
                  {ui.f.pct(b.weights[i], false)}
                </span>{" "}
                {info?.change === undefined ? (
                  <span className={TEXT_MUTED} title="24h return unavailable">
                    —
                  </span>
                ) : (
                  <span className={toneText(ui, info.change)}>
                    {ui.f.pct(info.change)}
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {b.strategy > 0 ? (
        <p className="mt-2 text-xs leading-5 text-[#9BA19A]">
          {ui.t("vault.cash", {
            value: ui.f.usd(b.strategy),
            pct: ui.f.pct(b.total > 0 ? b.strategy / b.total : 0, false),
          })}
        </p>
      ) : null}
      <div className="mt-4 border-t border-white/[0.06] pt-4">
        <TreasuryPanel ctx={ctx} index={index} />
      </div>
    </Panel>
  );
}

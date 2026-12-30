"use client";
import { ImagePlus } from "lucide-react";
import { bpsText } from "../create/bps";
import { pctToBps, shortAddress, type CreatePick } from "../core";
import { Amount } from "../ui/Amount";
import { cx } from "../ui/classNames";
import { R_CTRL, SHADES, TEXT_MUTED } from "../ui/tokens";
import type { Ui } from "../shell/context";
import type { IndexQuote } from "./types";

/** Identity, spend ceiling and composition of a launch. Amounts come only from the prepared quote. */
export function LaunchReviewSummary({
  ui,
  onEditBasket,
  name,
  symbol,
  image,
  total,
  picks,
  symbols,
  rows,
}: {
  ui: Ui;
  onEditBasket: () => void;
  name: string;
  symbol: string;
  image: string;
  total: string;
  picks: CreatePick[];
  /** Display symbols keyed by lowercase address, for use before a quote exists. */
  symbols?: Record<string, string>;
  rows: IndexQuote["rows"];
}) {
  const picked = new Set(picks.map((pick) => pick.asset.toLowerCase()));
  const composition = [
    ...picks.map((pick, i) => {
      const address = pick.asset.toLowerCase();
      const quoted = rows.filter((row) => row.token.address.toLowerCase() === address);
      return {
        address,
        quoted,
        bps: pctToBps(pick.weight),
        swatch: SHADES[i % SHADES.length],
        label: quoted[0]?.token.symbol ?? symbols?.[address] ?? shortAddress(pick.asset),
      };
    }),
    // A quoted token outside the picks is still shown, without a weight.
    ...rows
      .filter((row) => !picked.has(row.token.address.toLowerCase()))
      .map((row) => ({
        address: row.token.address.toLowerCase(),
        quoted: [row],
        bps: undefined,
        swatch: "bg-white/20",
        label: row.token.symbol,
      })),
  ];

  const unassigned = Math.max(0, 10_000 - picks.reduce((sum, pick) => sum + pctToBps(pick.weight), 0));

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex items-center gap-3">
        <span
          className={cx(
            "grid h-14 w-14 shrink-0 place-items-center overflow-hidden border border-white/15 bg-black/30",
            R_CTRL,
          )}
        >
          {image ? (
            <img src={image} alt="" className="h-full w-full object-cover" />
          ) : (
            <ImagePlus aria-hidden="true" className={cx("h-5 w-5", TEXT_MUTED)} />
          )}
        </span>
        <div className="min-w-0">
          <p className="break-words text-2xl font-black leading-tight">
            {name || "—"}{" "}
            <span className={cx("break-all font-mono text-sm", TEXT_MUTED)}>{symbol.toUpperCase() || "—"}</span>
          </p>
        </div>
      </div>

      <dl className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <dt className="font-bold">{ui.t("review.purchase")}</dt>
        <dd className="break-all font-mono text-2xl font-black tabular-nums">{total} USDC</dd>
        <dd className={cx("w-full text-xs leading-5", TEXT_MUTED)}>{ui.t("review.purchaseNote")}</dd>
      </dl>

      {composition.length ? (
        <div className="min-w-0">
          <div className="mb-2 flex items-center justify-between gap-3">
            <h4 className="font-bold">{ui.t("vaultLaunch.composition")}</h4>
            <button
              type="button"
              onClick={onEditBasket}
              className={cx("text-xs font-semibold underline underline-offset-4 hover:text-white", TEXT_MUTED)}
            >
              {ui.t("vaultLaunch.editBasket")}
            </button>
          </div>
          <div aria-hidden="true" data-fusion-bar="" className="flex h-1.5 w-full gap-px overflow-hidden bg-white/10">
            {composition.map((item) =>
              item.bps && item.bps > 0 ? (
                <div key={item.address} className={item.swatch} style={{ width: `${item.bps / 100}%` }} />
              ) : null,
            )}
          </div>
          <ul aria-label={ui.t("review.composition")} className="divide-y divide-white/[0.06] text-sm">
            {composition.map((item) => (
              <li
                key={item.address}
                className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-x-3 py-2 sm:grid-cols-[1.5rem_minmax(0,1fr)_minmax(0,auto)]"
              >
                <span aria-hidden="true" className={cx("h-6 w-6 sm:row-span-2", item.swatch)} />
                <span className="min-w-0 break-all font-bold sm:row-span-2">{item.label}</span>
                <span
                  className={cx(
                    "col-start-3 row-start-1 text-right font-mono text-xs tabular-nums sm:row-start-2",
                    TEXT_MUTED,
                  )}
                >
                  {item.bps === undefined ? "—" : `${bpsText(item.bps)}%`}
                </span>
                <span className="col-span-3 row-start-2 min-w-0 text-right font-mono text-xs tabular-nums sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:text-sm">
                  {item.quoted.map((row, i) => (
                    <span key={i} className="block break-all">
                      <Amount raw={row.amount} token={row.token} />
                    </span>
                  ))}
                </span>
              </li>
            ))}
            {unassigned > 0 && (
              <li className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-x-3 py-2">
                <span aria-hidden="true" className="h-6 w-6 bg-white/10" />
                <span className={cx("truncate", TEXT_MUTED)}>{ui.t("launch.weights.unassigned")}</span>
                <span className={cx("text-right font-mono text-xs tabular-nums", TEXT_MUTED)}>
                  {bpsText(unassigned)}%
                </span>
              </li>
            )}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

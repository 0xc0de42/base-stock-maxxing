"use client";
import type { ReactNode } from "react";
import type { Address } from "../core";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { marketTone } from "../ui/marketTone";
import { SecNo } from "../ui/SectionTitle";
import { ACCENT_TEXT } from "../ui/tokens";

export interface VaultShare {
  token: Address;
  symbol: string;
  share: number;
}

/** Markets named under the bar. */
const NAMED = 6;
const REST_TONE = "bg-white/20";

/** Section 01: what community vaults hold and how it splits between markets. Presentation only, so every data
 * source shows the same section. `rest` is the share of the markets not listed in `shares`. */
export function VaultTotals({
  ui,
  total,
  markets,
  volume,
  shares,
  rest = 0,
  note,
  onOpen,
}: {
  ui: Ui;
  total: ReactNode;
  markets: ReactNode;
  volume?: ReactNode;
  shares: readonly VaultShare[] | "loading";
  rest?: number;
  note?: string;
  onOpen?: (token: Address) => void;
}) {
  // Without a remainder every market has its own segment. With one, only the named markets do.
  const listed = shares === "loading" ? [] : rest > 0 ? shares.slice(0, NAMED) : shares;
  const other = rest > 0 ? Math.max(0, 1 - listed.reduce((sum, row) => sum + row.share, 0)) : 0;
  const width = (share: number) => ({ width: `${Math.max(share * 100, 1)}%` });
  return (
    <section data-fusion-split="" className="border-t border-white/[0.08] p-4 sm:p-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-bold">
            <SecNo n={1} />
            {ui.t("discover.vaultTotal")}
          </h2>
          <p
            data-fusion-vault-total=""
            className={cx(
              "mt-3 break-words font-mono text-3xl font-black leading-none tracking-tight sm:text-5xl",
              ACCENT_TEXT,
            )}
          >
            {total}
          </p>
          {note ? <p className="mt-2 text-xs text-[#9BA19A]">{note}</p> : null}
        </div>
        <dl className="flex gap-6">
          <div>
            <dt className="text-xs text-[#9BA19A]">{ui.t("discover.markets")}</dt>
            <dd className="mt-1 font-mono text-lg font-bold">{markets}</dd>
          </div>
          {volume !== undefined ? (
            <div>
              <dt className="text-xs text-[#9BA19A]">{ui.t("discover.volume")}</dt>
              <dd className="mt-1 font-mono text-lg font-bold">{volume}</dd>
            </div>
          ) : null}
        </dl>
      </div>
      {shares === "loading" || listed.length ? (
        <div className="mt-5" aria-busy={shares === "loading"}>
          <p className="text-[11px] font-semibold uppercase tracking-wide text-[#7C827C]">
            {ui.t("discover.vaultShare")}
          </p>
          <div
            aria-hidden="true"
            data-fusion-bar=""
            className={cx(
              "mt-2 flex h-3 w-full gap-[2px] overflow-hidden rounded-full",
              shares === "loading" && "animate-pulse bg-white/10",
            )}
          >
            {listed.map((row) => (
              <div key={row.token} className={marketTone(row.symbol).bg} style={width(row.share)} />
            ))}
            {other > 0 ? <div className={REST_TONE} style={width(other)} /> : null}
          </div>
          <div className="mt-2 flex min-h-[16px] flex-wrap gap-x-4 gap-y-1">
            {listed.slice(0, NAMED).map((row) => (
              <button
                key={row.token}
                type="button"
                disabled={!onOpen}
                onClick={() => onOpen?.(row.token)}
                className="flex items-center gap-1.5 font-mono text-[11px] text-[#9BA19A] enabled:hover:text-white"
              >
                <span aria-hidden="true" className={cx("h-2 w-2 rounded-[2px]", marketTone(row.symbol).bg)} />
                {row.symbol} {ui.f.pct(row.share, false)}
              </button>
            ))}
            {other > 0 ? (
              <span className="flex items-center gap-1.5 font-mono text-[11px] text-[#9BA19A]">
                <span aria-hidden="true" className={cx("h-2 w-2 rounded-[2px]", REST_TONE)} />
                {ui.t("discover.vaultShareOther")} {ui.f.pct(other, false)}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

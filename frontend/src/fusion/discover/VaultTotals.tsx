"use client";
import type { ReactNode } from "react";
import type { Address } from "../core";
import type { Ui } from "../shell/context";

interface VaultShare {
  token: Address;
  symbol: string;
  share: number;
}

/** Markets named as the largest. */
const NAMED = 3;

/** What community vaults hold, how many markets there are and which are the largest. Presentation only, so every
 * data source shows the same section. */
export function VaultTotals({
  ui,
  total,
  markets,
  volume,
  shares,
  note,
  onOpen,
}: {
  ui: Ui;
  total: ReactNode;
  markets: ReactNode;
  volume?: ReactNode;
  shares: readonly VaultShare[] | "loading";
  note?: string;
  onOpen?: (token: Address) => void;
}) {
  const loading = shares === "loading";
  const largest = loading ? [] : shares.slice(0, NAMED);
  const label = "text-xs text-muted";
  return (
    <section
      data-fusion-split=""
      className="flex flex-wrap items-end gap-x-8 gap-y-3 border-t border-white/[0.08] p-3 sm:gap-y-4 sm:p-5"
    >
      <div className="min-w-0 max-sm:w-full">
        <h2 className="text-xs font-bold sm:text-base">{ui.t("discover.vaultTotal")}</h2>
        {/* Fixed px on phones, so eight digits and the currency stay on one line. */}
        <p
          data-fusion-vault-total=""
          className="mt-1.5 break-words font-mono text-[26px] font-black leading-none tracking-tight sm:mt-2 sm:text-[40px]"
        >
          {total}
        </p>
        {note ? <p className="mt-2 text-xs text-muted">{note}</p> : null}
      </div>
      <dl className="flex gap-6 max-sm:w-full max-sm:justify-between">
        <div className="max-sm:flex max-sm:items-baseline max-sm:gap-2">
          <dt className={label}>{ui.t("discover.markets")}</dt>
          <dd className="font-mono text-[16px] font-bold sm:mt-1 sm:text-[26px]">{markets}</dd>
        </div>
        {volume !== undefined ? (
          <div className="max-sm:flex max-sm:items-baseline max-sm:gap-2">
            <dt className={label}>{ui.t("discover.volume")}</dt>
            <dd className="font-mono text-[16px] font-bold sm:mt-1 sm:text-[26px]">{volume}</dd>
          </div>
        ) : null}
      </dl>
      {/* Only where it fits beside the totals: the list below can be sorted the same way. */}
      {loading || largest.length ? (
        <div className="ml-auto hidden min-[1360px]:block" aria-busy={loading}>
          <p className={label}>{ui.t("discover.largest")}</p>
          <div className="mt-1 flex min-h-[39px] items-center gap-5">
            {largest.map((row) => (
              <button
                key={row.token}
                type="button"
                disabled={!onOpen}
                onClick={() => onOpen?.(row.token)}
                className="flex min-h-[36px] items-center gap-1.5 font-mono text-sm font-bold underline-offset-4 enabled:hover:underline"
              >
                {row.symbol} <span className="font-normal text-muted">{ui.f.pct(row.share, false)}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

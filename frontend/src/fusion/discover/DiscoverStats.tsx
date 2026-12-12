"use client";
import { backing, toNum } from "../core";
import { totalBacking } from "../live/h0";
import type { Ctx } from "../shell/context";
import { Amount } from "../ui/Amount";
import { cx } from "../ui/classNames";
import { marketTone } from "../ui/marketTone";
import { SecNo } from "../ui/SectionTitle";
import { ACCENT_TEXT } from "../ui/tokens";

/** Section 01: community vault totals. Split from the market list so the hero above it stays mounted. */
export function DiscoverStats({ ctx }: { ctx: Ctx }) {
  const { ui, snap } = ctx;
  const rows = snap.indexes.map((index) => ({
    index,
    b: backing(snap, index),
    volume: index.volume === undefined ? null : toNum(index.volume),
  }));
  const vaultTotal = rows.reduce((sum, row) => sum + row.b.total, 0);
  const hasVolume = rows.some((row) => row.volume !== null);
  const volumeTotal = rows.reduce((sum, row) => sum + (row.volume ?? 0), 0);
  const byVault = [...rows].sort((a, z) => z.b.total - a.b.total);
  return (
    <section
      data-fusion-split=""
      className="border-t border-white/[0.08] p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-bold">
            <SecNo n={1} />
            {ui.t("discover.vaultTotal")}
          </h2>
          <p
            className={cx(
              "mt-3 break-words font-mono text-3xl font-black leading-none tracking-tight sm:text-5xl",
              ACCENT_TEXT,
            )}
          >
            {snap.live ? <Amount raw={totalBacking(snap.live)} token={snap.live.quote} /> : ui.f.usd(vaultTotal)}
          </p>
        </div>
        <dl className="flex gap-6">
          <div>
            <dt className="text-xs text-[#9BA19A]">
              {ui.t("discover.markets")}
            </dt>
            <dd className="mt-1 font-mono text-lg font-bold">
              {ui.f.int(snap.live?.markets.length ?? rows.length)}
            </dd>
          </div>
          {hasVolume ? (
            <div>
              <dt className="text-xs text-[#9BA19A]">
                {ui.t("discover.volume")}
              </dt>
              <dd className="mt-1 font-mono text-lg font-bold">
                {ui.f.usd(volumeTotal)}
              </dd>
            </div>
          ) : null}
        </dl>
      </div>
      {vaultTotal > 0 ? (
        <div className="mt-5">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-[#7C827C]">
            {ui.t("discover.vaultShare")}
          </p>
          <div
            aria-hidden="true"
            data-fusion-bar=""
            className="mt-2 flex h-3 w-full gap-[2px] overflow-hidden rounded-full"
          >
            {byVault.map((row) => (
              <div
                key={row.index.token}
                className={marketTone(row.index.symbol).bg}
                style={{
                  width: `${Math.max((row.b.total / vaultTotal) * 100, 1)}%`,
                }}
              />
            ))}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {byVault.slice(0, 6).map((row) => (
              <button
                key={row.index.token}
                type="button"
                onClick={() => ctx.open(row.index.token)}
                className="flex items-center gap-1.5 font-mono text-[11px] text-[#9BA19A] hover:text-white"
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    "h-2 w-2 rounded-[2px]",
                    marketTone(row.index.symbol).bg,
                  )}
                />
                {row.index.symbol} {ui.f.pct(row.b.total / vaultTotal, false)}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

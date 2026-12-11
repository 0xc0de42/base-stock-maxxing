"use client";
import { DAY, type IndexState, low, same, shortAddress, toNum } from "../core";
import type { Ctx } from "../shell/context";
import { cx } from "../ui/classNames";
import { MARKET_TONES } from "../ui/marketTone";
import { Panel } from "../ui/Panel";
import { SectionTitle } from "../ui/SectionTitle";
import { Sticker } from "../ui/Sticker";
import { R_CTRL } from "../ui/tokens";

function TraderMark({ address }: { address: string }) {
  const tone =
    MARKET_TONES[parseInt(address.slice(2, 4), 16) % MARKET_TONES.length];
  const bits = parseInt(address.slice(-4), 16);
  return (
    <span
      aria-hidden="true"
      className="grid h-7 w-7 shrink-0 grid-cols-3 border border-white/15 bg-black/40"
    >
      {Array.from({ length: 9 }, (_, i) =>
        (bits >> (Math.floor(i / 3) * 2 + (i % 3 === 1 ? 1 : 0))) & 1 ? (
          <span key={i} className={tone.bg} />
        ) : (
          <span key={i} />
        ),
      )}
    </span>
  );
}

export function BuyersStrip({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, now, wallet } = ctx;
  if (!index.tape) return null;
  const buys = index.tape.filter((trade) => trade.side === "buy");
  const day = buys.filter((trade) => now - trade.at < DAY);
  const wallets = new Set(day.map((trade) => low(trade.trader))).size;
  const spent = day.reduce((sum, trade) => sum + trade.usd, 0n);
  return (
    <Panel>
      <SectionTitle
        n={1}
        title={ui.t("buyers.title")}
        hint={ui.t("buyers.hint", {
          n: ui.f.int(wallets),
          usd: ui.f.usd(toNum(spent)),
        })}
      />
      {buys.length === 0 ? (
        <p className="mt-3 text-sm text-[#9BA19A]">{ui.t("buyers.empty")}</p>
      ) : (
        <ul className="-mx-4 mt-3 flex gap-2 overflow-x-auto px-4 pb-2">
          {buys.slice(0, 12).map((trade, i) => (
            <li
              key={i}
              className={cx(
                "flex shrink-0 items-center gap-2.5 border border-white/10 bg-black/30 px-3 py-2",
                R_CTRL,
              )}
            >
              <TraderMark address={trade.trader} />
              <span className="min-w-0">
                <span className="flex items-center gap-2 font-mono text-sm font-bold">
                  {ui.f.usd(toNum(trade.usd))}
                  {wallet.address && same(trade.trader, wallet.address) ? (
                    <Sticker tone="you">{ui.t("buyers.you")}</Sticker>
                  ) : null}
                </span>
                <span className="block font-mono text-[11px] text-[#7C827C]">
                  {shortAddress(trade.trader)} ·{" "}
                  {ui.t("time.ago", { time: ui.f.duration(now - trade.at) })}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

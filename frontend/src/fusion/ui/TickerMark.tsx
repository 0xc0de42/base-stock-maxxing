"use client";
import { cx } from "./classNames";
import { marketTone } from "./marketTone";
import { R_CTRL } from "./tokens";

export function TickerMark({ symbol, large }: { symbol: string; large?: boolean }) {
  const long = symbol.length > 4;
  const size = large
    ? long
      ? "h-14 w-14 text-[11px]"
      : "h-14 w-14 text-sm"
    : long
      ? "h-10 w-10 text-[9px]"
      : "h-10 w-10 text-[11px]";
  const tone = marketTone(symbol);
  return (
    <span
      aria-hidden="true"
      className={cx(
        "grid shrink-0 place-items-center px-0.5 font-mono font-black leading-none",
        tone.bg,
        tone.text,
        R_CTRL,
        size,
      )}
    >
      {symbol.slice(0, 7)}
    </span>
  );
}

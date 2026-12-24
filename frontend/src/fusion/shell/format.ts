import { DAY, HOUR, type Params, UTC8 } from "../core";
import type { Format, Ui } from "./context";

export function createFormat(
  zh: boolean,
  t: (key: string, params?: Params) => string,
): Format {
  const nf = (max: number, min = 0) =>
    new Intl.NumberFormat(zh ? "zh-CN" : "en-US", {
      maximumFractionDigits: max,
      minimumFractionDigits: min,
    });
  const price = (value: number) => {
    if (value > 0 && value < 0.000001) return value.toPrecision(4);
    if (value >= 1000) return nf(2, 2).format(value);
    if (value >= 1) return nf(4, 2).format(value);
    if (value >= 0.01) return nf(5, 4).format(value);
    return nf(8, 6).format(value);
  };
  const big = (value: number) => {
    const units: Array<[number, string]> = zh
      ? [
          [1e8, t("unit.yi")],
          [1e4, t("unit.wan")],
        ]
      : [
          [1e9, t("unit.b")],
          [1e6, t("unit.m")],
          [1e3, t("unit.k")],
        ];
    for (const [size, unit] of units)
      if (Math.abs(value) >= size)
        return `${nf(2).format(value / size)}${unit}`;
    return nf(2).format(value);
  };
  const sig = (value: number) =>
    new Intl.NumberFormat(zh ? "zh-CN" : "en-US", {
      maximumSignificantDigits: 4,
    }).format(value);
  const qty = (value: number) =>
    value >= 10_000
      ? big(value)
      : value >= 1
        ? nf(4).format(value)
        : sig(value);
  const shares = (value: number) =>
    value >= 10_000
      ? big(value)
      : value >= 1
        ? nf(2, 2).format(value)
        : sig(value);
  const pct = (value: number, signed = true) => {
    const sign = signed && value > 0 ? "+" : value < 0 ? "−" : "";
    return `${sign}${nf(2, 2).format(Math.abs(value) * 100)}%`;
  };
  const duration = (seconds: number) => {
    const s = Math.max(0, Math.floor(seconds));
    if (s >= DAY)
      return t("time.dh", {
        d: Math.floor(s / DAY),
        h: Math.floor((s % DAY) / HOUR),
      });
    if (s >= HOUR)
      return t("time.hm", {
        h: Math.floor(s / HOUR),
        m: Math.floor((s % HOUR) / 60),
      });
    return t("time.m", { m: Math.max(1, Math.ceil(s / 60)) });
  };
  return {
    price,
    qty,
    shares,
    pct,
    big,
    duration,
    usd: (value: number) =>
      `${value >= 10_000 ? big(value) : nf(2, 2).format(value)} ${t("unit.usd")}`,
    int: (value: number) => nf(0).format(value),
    total: (value: number) => nf(2).format(value),
    bps: (value: number) => `${nf(2).format(value / 100)}%`,
  };
}

export const dateLabel = (seconds: number) => {
  const date = new Date((seconds + UTC8) * 1000);
  return `${String(date.getUTCMonth() + 1).padStart(2, "0")}/${String(date.getUTCDate()).padStart(2, "0")}`;
};

export const toneText = (ui: Ui, value: number) =>
  value > 0 ? ui.upText : value < 0 ? ui.downText : "text-[#9BA19A]";

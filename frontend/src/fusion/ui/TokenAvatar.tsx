"use client";
import { useState } from "react";
import { low } from "../core";
import { cx } from "./classNames";

const AVATAR_EMOJI = [
  "🐸",
  "🐶",
  "🐱",
  "🦍",
  "🐳",
  "🚀",
  "🌙",
  "💎",
  "🔥",
  "🍌",
  "🐷",
  "🦊",
  "🐻",
  "🐼",
  "🐵",
  "👽",
  "🤖",
  "👾",
  "🍕",
  "🦄",
  "🐉",
  "🐙",
  "🦈",
  "🍄",
  "⚡",
  "🧠",
  "🥷",
  "👑",
  "🐲",
  "🦖",
];

const AVATAR_BG = [
  "#C8F43C",
  "#6A45FF",
  "#FF7444",
  "#FFC53D",
  "#48B2FF",
  "#3DD68C",
  "#FF5C9A",
  "#EEF1E2",
  "#A792FF",
];

/** Placeholder token image: an emoji on a colour, fixed per address. Real token images replace it via src. */
export function TokenAvatar({
  seed,
  symbol,
  size = "sm",
  src,
  pending = false,
}: {
  seed: string;
  symbol: string;
  size?: "xs" | "sm" | "md" | "lg";
  src?: string;
  /** The image is still being looked up: show a plain tile, not a placeholder that would be swapped. */
  pending?: boolean;
}) {
  const [failedSource, setFailedSource] = useState<string>();
  let h = 0;
  for (const ch of low(seed) + symbol)
    h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  const dims = {
    xs: "h-7 w-7 text-sm",
    sm: "h-10 w-10 text-xl",
    md: "h-12 w-12 text-2xl",
    lg: "aspect-square w-full text-6xl",
  }[size];
  if (src && src !== failedSource)
    return (
      <img
        src={src}
        alt=""
        onError={() => setFailedSource(src)}
        referrerPolicy="no-referrer"
        className={cx("shrink-0 bg-white/10 object-cover", dims)}
      />
    );
  if (pending && !src) return <span aria-hidden="true" className={cx("block shrink-0 bg-white/10", dims)} />;
  return (
    <span
      aria-hidden="true"
      className={cx("grid shrink-0 place-items-center leading-none", dims)}
      style={{ background: AVATAR_BG[h % AVATAR_BG.length] }}
    >
      {AVATAR_EMOJI[(h >>> 4) % AVATAR_EMOJI.length]}
    </span>
  );
}
